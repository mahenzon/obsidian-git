import type { DataAdapter } from "obsidian";
import type { IsomorphicGit } from "../isomorphicGit";
import { Bridge, type Reply } from "./bridge";
import {
    digest,
    equal,
    Journal,
    objectPath,
    plan,
    read,
    readAll,
    readBatch,
    batchBytes,
    rootPrefix,
    safe,
    type Files,
} from "./storage";

const maxObjectBytes = 96 * 1024 * 1024;
const objectLimit =
    "Git objects exceed the 96 MiB experimental limit. Switch to JavaScript.";
const oid = /^[0-9a-f]{40}$/;
const text = (data: ArrayBuffer | null | undefined) =>
    data ? new TextDecoder().decode(data).trim() : "";
function refName(name: string) {
    safe(name);
    if (
        !/^[a-zA-Z0-9_./-]+$/.test(name) ||
        name.includes("..") ||
        name.endsWith(".lock") ||
        name.includes("/.")
    )
        throw Error("Unsupported Git reference");
    return name;
}
export async function listFiles(a: DataAdapter, root: string, folder = "") {
    const paths: string[] = [];
    const dirs = [folder];
    while (dirs.length) {
        const items = await Promise.all(
            dirs
                .splice(0, 8)
                .map((dir) => a.list((root + dir).replace(/\/$/, "") || "/"))
        );
        for (const item of items) {
            for (const [entries, result] of [
                [item.folders, dirs],
                [item.files, paths],
            ] as const) {
                for (const full of entries) {
                    if (!full.startsWith(root + folder))
                        throw Error("File outside repository");
                    const name = full.slice(root.length);
                    if (!folder && name === ".git") continue;
                    safe(folder ? name.slice(5) : name);
                    result.push(name);
                    if (paths.length + dirs.length > 60000)
                        throw Error(
                            "Repository exceeds experimental file limit"
                        );
                }
            }
        }
    }
    return paths;
}
export async function batch(
    paths: string[],
    fn: (files: string[]) => Promise<void>
) {
    for (let i = 0; i < paths.length; i += 48) await fn(paths.slice(i, i + 48));
}

function sameSnapshot(a: Files, b: Files) {
    if (a.size !== b.size) return false;
    for (const [name, bytes] of a) {
        const current = b.get(name);
        if (current === undefined || !equal(bytes, current)) return false;
    }
    return true;
}
export class Repository {
    private worker?: Bridge;
    statusHits = 0;
    private statusCache?: {
        original: Files;
        paths: string[];
        ignores: [string, ArrayBuffer][];
        result: Reply;
    };
    private disposed = false;
    private lastIndex?: ArrayBuffer;
    private objectBytes = 0;
    private adapter: DataAdapter;
    private fingerprint = "";
    private config?: {
        hash: string;
        name?: string;
        email?: string;
        remote?: string;
        merge?: string;
        url?: string;
    };
    readonly journal: Journal;
    readonly root: string;
    constructor(private manager: IsomorphicGit) {
        this.root = rootPrefix(manager.plugin.settings.basePath);
        this.adapter = manager.app.vault.adapter;
        this.journal = new Journal(manager.app, this.root);
    }
    get capacity() {
        return this.worker?.capacity ?? 0;
    }
    dispose() {
        this.disposed = true;
        this.close();
    }
    close() {
        this.worker?.close();
        this.worker = undefined;
        this.lastIndex = undefined;
        this.statusCache = undefined;
        this.objectBytes = 0;
        this.fingerprint = "";
    }
    async startWorker() {
        if (this.disposed) throw Error("Git manager unloaded");
        if (!this.worker) {
            this.worker = new Bridge(this.manager.plugin);
            await this.worker.start();
        }
        return this.worker;
    }
    private async scanObjects() {
        const paths = (
            await listFiles(this.adapter, this.root, ".git/objects")
        ).filter((path) => objectPath.test(path));
        const worker = this.worker;
        if (this.disposed || !worker) throw Error("Git manager unloaded");
        const active = () => {
            if (worker !== this.worker || this.disposed)
                throw Error("Git manager unloaded");
        };
        let total = 0;
        // Preflight sizes before allocating pack or loose-object payloads.
        // Unknown sizes run alone. Account again for the actual bytes read.
        await batch(paths, async (names) => {
            active();
            const sizes = await readAll(names, async (path) => ({
                path,
                size: (await this.adapter.stat(this.root + path))?.size,
            }));
            for (let i = 0; i < sizes.length;) {
                active();
                const group = readBatch(
                    sizes,
                    i,
                    16,
                    ({ size }) => size ?? batchBytes + 1
                );
                i += group.names.length;
                if (
                    group.names[0]!.size !== undefined &&
                    total + group.size > maxObjectBytes
                )
                    throw Error(objectLimit);
                const files = await readAll(group.names, async ({ path }) => {
                    const data = await this.adapter.readBinary(
                        this.root + path
                    );
                    total += data.byteLength;
                    if (total > maxObjectBytes) throw Error(objectLimit);
                    return [path, data] as const;
                });
                active();
                await worker.call(
                    { op: "objects", files },
                    files.map(([, bytes]) => bytes)
                );
            }
        });
        active();
        this.objectBytes = total;
    }
    private async snapshot() {
        if (this.journal.pending)
            throw Error("Restart Obsidian to finish an interrupted Git write");
        const a = this.adapter;
        const original: Files = new Map();
        const listing = await a.list(this.root + ".git");
        const get = async (path: string) => {
            const full = this.root + path;
            // Direct reads of listed files fail if a concurrent writer removed them.
            const bytes = listing.files.includes(full)
                ? await a.readBinary(full)
                : await read(a, full);
            original.set(path, bytes);
            return bytes;
        };
        for (const path of [...listing.files, ...listing.folders]) {
            if (
                /\/(?:MERGE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|rebase-apply|rebase-merge|sequencer|shallow|[^/]*\.lock)$/.test(
                    path
                )
            )
                throw Error(
                    "Repository busy, shallow or in conflict. Use JavaScript after resolving pending operations."
                );
        }
        const [headFile, index, packed, configFile] = await Promise.all(
            [".git/HEAD", ".git/index", ".git/packed-refs", ".git/config"].map(
                get
            )
        );
        const match = /^ref: refs\/heads\/(.+)$/.exec(text(headFile));
        if (!match || !index)
            throw Error(
                "WASM requires a branch with an existing commit and index"
            );
        const branchName = refName(match[1]!);
        const ref = ".git/refs/heads/" + branchName;
        const hash = digest(configFile ?? null) + ":" + branchName;
        if (!this.config || this.config.hash !== hash) {
            const name = await this.manager.getConfig("user.name");
            const email = await this.manager.getConfig("user.email");
            const remote = await this.manager.getConfig(
                "branch." + branchName + ".remote"
            );
            const merge = await this.manager.getConfig(
                "branch." + branchName + ".merge"
            );
            const url = remote
                ? await this.manager.getRemoteUrl(remote)
                : undefined;
            if (
                /(?:^|\n)\s*(?:\[include|(?:worktree|objectformat|sparsecheckout|pushurl)\s*=|autocrlf\s*=\s*(?:true|input))/i.test(
                    text(configFile)
                )
            )
                throw Error(
                    "Unsupported Git configuration. Use the standard backend."
                );
            this.config = { hash, name, email, remote, merge, url };
        }
        const { name, email, remote, merge, url } = this.config;
        const branch = merge?.startsWith("refs/heads/")
            ? refName(merge)
            : undefined;
        const tracking =
            remote && branch
                ? ".git/refs/remotes/" +
                  refName(remote) +
                  "/" +
                  branch.slice(11)
                : undefined;
        const resolve = async (path: string) => {
            if (await a.exists(this.root + path + ".lock"))
                throw Error("Git reference locked");
            const loose = await get(path);
            const value = loose
                ? text(loose)
                : text(packed)
                      .split("\n")
                      .find((line) => line.endsWith(" " + path.slice(5)))
                      ?.slice(0, 40);
            if (value && !oid.test(value)) throw Error("Invalid branch tip");
            return value;
        };
        const [head, upstream] = await Promise.all([
            resolve(ref),
            tracking ? resolve(tracking) : undefined,
        ]);
        if (!head)
            throw Error(
                "No branch tip. Use JavaScript for the initial commit."
            );
        for (const path of [
            ".git/index.lock",
            ".git/HEAD.lock",
            ref + ".lock",
            ...(tracking ? [tracking + ".lock"] : []),
        ])
            original.set(path, null);
        return {
            original,
            remote,
            url,
            inputs: {
                name,
                email,
                branch,
                ref,
                tracking,
                head,
                upstream,
                index,
            },
        };
    }
    async hashes(files: ArrayBuffer[]) {
        return (await this.worker!.call({ op: "hash", files }, files)).hashes;
    }
    private async prepare(inputs: {
        head: string;
        upstream?: string;
        index: ArrayBuffer;
    }) {
        const marker = inputs.head + inputs.upstream;
        if (
            this.lastIndex &&
            (marker !== this.fingerprint ||
                !equal(inputs.index, this.lastIndex))
        )
            this.close();
        const worker = await this.startWorker();
        if (marker !== this.fingerprint) await this.scanObjects();
        this.lastIndex = inputs.index;
        this.fingerprint = marker;
        return worker;
    }
    // Only the worker's immutable index/ignore result is reusable. The caller
    // still compares working files, including all pending verification.
    async inspect(paths: string[], ignores: [string, ArrayBuffer][]) {
        const { original, inputs } = await this.snapshot();
        if (this.disposed) throw Error("Git manager unloaded");
        const old = this.statusCache;
        if (
            old &&
            sameSnapshot(old.original, original) &&
            paths.length === old.paths.length &&
            paths.every((p, i) => old.paths[i] === p) &&
            ignores.length === old.ignores.length &&
            ignores.every(([p, b], i) => {
                const prev = old.ignores[i]!;
                return prev[0] === p && equal(prev[1], b);
            })
        ) {
            this.statusHits++;
            return old.result;
        }
        this.statusCache = undefined;
        const worker = await this.prepare(inputs);
        const result = await worker.call({
            op: "status",
            ...inputs,
            paths,
            ignores,
        });
        if (this.disposed) throw Error("Git manager unloaded");
        if (ignores.reduce((n, [, b]) => n + b.byteLength, 0) <= 1024 * 1024)
            this.statusCache = {
                original,
                paths: paths.slice(),
                ignores: ignores.map(([p, b]) => [p, b.slice(0)]),
                result,
            };
        return result;
    }
    async execute(
        op: "stage" | "commit" | "fetch" | "push" | "pull",
        args: Record<string, unknown> & {
            files?: [string, ArrayBuffer | null][];
        } = {}
    ) {
        this.statusCache = undefined;
        const { original, remote, url, inputs } = await this.snapshot();
        if (
            ["push", "pull", "fetch"].includes(op) &&
            (!url ||
                !inputs.tracking ||
                (args.remote && args.remote !== remote))
        )
            throw Error(
                "Configure a tracking branch and use its default remote for WASM sync."
            );
        if (["pull", "commit"].includes(op) && (!inputs.name || !inputs.email))
            throw Error("Set a Git author name and email first.");
        const worker = await this.prepare(inputs);
        if (op === "push" && !inputs.upstream)
            throw Error("Fetch the remote branch before pushing");
        // Stage inputs belong to this operation. Keep the index, preimages
        // and journal guards on the main thread.
        const transfer = new Set<ArrayBuffer>();
        for (const [, bytes] of args.files ?? [])
            if (bytes) transfer.add(bytes);
        const response = await worker.call(
            { op, ...inputs, ...args },
            [...transfer],
            ["push", "pull", "fetch"].includes(op) ? url : undefined
        );
        const { updates, preimages } = response;
        if (response.code === 3 && op === "pull") {
            const backup = ".git/refs/obsidian-backup/" + inputs.head;
            const prev = await read(this.adapter, this.root + backup);
            if (prev && text(prev) !== inputs.head)
                throw Error("Backup reference already exists");
            original.set(backup, prev);
            updates.set(
                backup,
                new TextEncoder().encode(inputs.head + "\n").buffer
            );
        }
        if (this.disposed) throw Error("Git manager unloaded");
        if (updates.size) {
            const changes = plan(
                updates,
                preimages,
                original,
                this.manager.app.vault.configDir
            );
            await this.journal.commit(changes);
            for (const [path, data] of updates)
                if (objectPath.test(path) && data) {
                    this.objectBytes += data.byteLength;
                }
            if (this.objectBytes > maxObjectBytes) {
                this.close();
                return response;
            }
            const tip = text(updates.get(inputs.ref)) || inputs.head;
            const tracking =
                text(updates.get(inputs.tracking ?? "")) || inputs.upstream;
            this.fingerprint = tip + tracking;
            this.lastIndex = updates.get(".git/index") ?? inputs.index;
        }
        return response;
    }
}
