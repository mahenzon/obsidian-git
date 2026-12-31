import type { App } from "obsidian";
import type { Status, FileStatusResult } from "../../types";
import { batch, listFiles, type Repository } from "./repository";
import {
    batchBytes,
    read,
    readAll,
    readBatch,
    safe,
    type Bytes,
} from "./storage";

type Stamp = [string, string];
const verificationInterval = 5 * 60_000;
const readConcurrency = 16;
class MissingFile extends Error {
    constructor(readonly path: string) {
        super("File disappeared during verification. Refresh Git status.");
    }
}
const maxFileBytes = 16 * 1024 * 1024;
function checkSize(size: number) {
    if (size > maxFileBytes)
        throw Error("Files over 16 MiB require the JavaScript backend.");
}
export class Worktree {
    private cache = new Map<string, Stamp>();
    private changed = new Set<string>();
    private key: string;
    // Expected index IDs for unchecked paths. Only verified bytes enter cache.
    private verification?: Map<string, Stamp>;
    private firstScan = true;
    private pendingOnOpen?: Set<string>;
    // Session-only hints for provisional views. Commands always reread edits.
    private modified = new Map<string, Stamp>();
    private disposed = false;
    private saveTimer?: number;
    private listing?: {
        paths: string[];
        expires: number;
        visible: Set<string>;
    };
    private revision = 0;
    private auditAt = 0;
    profile: number[][] = [];
    hits = 0;
    reads = 0;
    readMs = 0;
    hashMs = 0;
    overlaps = 0;
    constructor(
        private app: App,
        private repo: Repository
    ) {
        this.key = "obsidian-git:wasm-stats-v2:" + repo.root;
        const saved: unknown = app.loadLocalStorage(this.key);
        if (Array.isArray(saved) && Array.isArray(saved[1])) {
            // Unfinished paths are scheduling hints, never clean fingerprints.
            this.pendingOnOpen = new Set(
                Array.isArray(saved[2]) ? saved[2] : []
            );
            if (
                Number.isFinite(saved[0]) &&
                saved[0] <= Date.now() + verificationInterval
            )
                this.auditAt = Number(saved[0]);
            for (const item of saved[1] as [string, Stamp][]) {
                if (
                    Array.isArray(item) &&
                    typeof item[0] === "string" &&
                    Array.isArray(item[1]) &&
                    /^[a-f0-9]{40}$/.test(item[1][1])
                )
                    this.cache.set(...item);
            }
        }
    }
    dispose() {
        this.disposed = true;
        this.flush();
    }
    private persistSoon() {
        if (!this.disposed && this.saveTimer === undefined)
            this.saveTimer = window.setTimeout(() => this.flush(), 1500);
    }
    flush() {
        // Hiding or unloading after the timer fired must save later progress.
        if (this.saveTimer === undefined && !this.verification) return;
        window.clearTimeout(this.saveTimer);
        this.saveTimer = undefined;
        // A slow first scan has not yet classified any unknown paths.
        if (this.firstScan && !this.pendingOnOpen) return;
        const unfinished = this.firstScan
            ? this.pendingOnOpen
            : this.verification?.keys();
        try {
            this.app.saveLocalStorage(this.key, [
                this.verification ? 0 : this.auditAt,
                [...this.cache],
                unfinished
                    ? [...unfinished].filter(
                          (p) => !this.cache.has(p) && !this.changed.has(p)
                      )
                    : [],
            ]);
        } catch {
            /* Storage pressure only forces a future rescan. */
        }
    }
    dirty(path: string, structural = false) {
        if (!path.startsWith(this.repo.root)) return;
        const name = path.slice(this.repo.root.length);
        this.changed.add(name);
        this.modified.delete(name);
        if (this.cache.delete(name)) this.persistSoon();
        if (structural) this.invalidateListing();
    }
    invalidateListing() {
        this.revision++;
        this.listing = undefined;
    }
    audit() {
        // Finish the old queue first if the app keeps switching in and out.
        this.modified.clear();
        const queue = new Map(this.verification);
        for (const [path, entry] of this.cache) queue.set(path, entry);
        this.verification = queue;
        this.invalidateListing();
        this.persistSoon();
    }
    get remaining() {
        return this.verification?.size ?? 0;
    }
    private finishVerification() {
        this.verification = undefined;
        this.modified.clear();
        this.auditAt = Date.now() + verificationInterval;
        this.persistSoon();
    }
    // One small batch per turn in the manager queue. Other commands can run between batches.
    async verifyNext() {
        const queue = this.verification;
        if (!queue) return false;
        const files: string[] = [];
        let changed = false;
        let size = 0;
        for (const [path, expected] of queue) {
            if (files.length >= 32) break;
            const full = this.repo.root + safe(path);
            const stat = this.app.vault.getFileByPath(full)?.stat;
            if (
                !stat ||
                this.changed.has(path) ||
                expected[0] !== this.stamp(path) ||
                stat.size > maxFileBytes
            ) {
                this.dirty(full, !stat);
                queue.delete(path);
                changed = true;
                continue;
            }
            if (files.length && size + stat.size > batchBytes) break;
            files.push(path);
            size += stat.size;
        }
        if (files.length) {
            const hashes: string[] = [];
            try {
                // Two small reads per turn allow overlap without increasing
                // the maximum number of files ahead of a queued command.
                await this.compare(files, (_, hash) => hashes.push(hash), 16);
            } catch (error) {
                // A delete can race the adapter before Obsidian emits its event.
                if (!(error instanceof MissingFile)) throw error;
                this.dirty(this.repo.root + error.path, true);
                queue.delete(error.path);
                return true;
            }
            if (queue !== this.verification || this.disposed) return false;
            files.forEach((path, i) => {
                const expected = queue.get(path)!;
                if (
                    this.changed.has(path) ||
                    expected[0] !== this.stamp(path)
                ) {
                    this.dirty(this.repo.root + path);
                    changed = true;
                } else if (expected[1] !== hashes[i]) {
                    this.cache.delete(path);
                    this.modified.set(path, [expected[0], hashes[i]!]);
                    changed = true;
                } else {
                    this.cache.set(path, expected);
                }
                queue.delete(path);
            });
        }
        if (!queue.size) this.finishVerification();
        else if (changed) this.persistSoon();
        return changed;
    }
    private fileBatch(paths: string[], offset: number, limit: number) {
        return readBatch(
            paths,
            offset,
            limit,
            (path) =>
                this.app.vault.getFileByPath(this.repo.root + path)?.stat
                    .size ?? maxFileBytes
        );
    }
    private async readFiles(paths: string[]) {
        const start = performance.now();
        // Keep a small number of reads in flight, refilling each slot as it
        // completes. Drain all slots before returning or reporting a deletion.
        const a = this.app.vault.adapter;
        const data: [string, ArrayBuffer][] = [];
        let cursor = 0;
        let missing: string | undefined;
        const slots = paths.slice(0, readConcurrency);
        await readAll(slots, async () => {
            while (cursor < paths.length) {
                const i = cursor++;
                const path = paths[i]!;
                const full = this.repo.root + path;
                try {
                    const bytes = await a.readBinary(full);
                    checkSize(bytes.byteLength);
                    data[i] = [path, bytes];
                } catch (error) {
                    cursor = paths.length;
                    if (await a.exists(full)) throw error;
                    missing = path;
                }
            }
        });
        if (missing) throw new MissingFile(missing);
        this.readMs += performance.now() - start;
        this.reads += data.length;
        return data;
    }
    private async hash(data: [string, ArrayBuffer][]) {
        const start = performance.now();
        const hashes = await this.repo.hashes(data);
        this.hashMs += performance.now() - start;
        return hashes;
    }
    // Read one batch ahead while the worker hashes the current one. Unknown
    // sizes and large attachments run alone. Worker requests never overlap.
    private async compare(
        paths: string[],
        visit: (path: string, hash: string) => void,
        limit = 96
    ) {
        if (!paths.length) return;
        let offset = 0;
        const take = () => {
            const group = this.fileBatch(paths, offset, limit);
            offset += group.names.length;
            return group;
        };
        let current = take();
        let data = await this.readFiles(current.names);
        while (current.names.length) {
            const next = take();
            const ahead =
                next.names.length && current.size + next.size <= batchBytes;
            if (ahead) this.overlaps++;
            const [hashed, readAhead] = await Promise.allSettled([
                this.hash(data),
                ahead ? this.readFiles(next.names) : undefined,
            ]);
            // A concurrent deletion must never mask a failed worker.
            if (hashed.status === "rejected") throw hashed.reason;
            if (readAhead.status === "rejected") throw readAhead.reason;
            const hashes = hashed.value,
                prefetched = readAhead.value;
            current.names.forEach((name, i) => visit(name, hashes[i]!));
            if (!next.names.length) break;
            data = prefetched ?? (await this.readFiles(next.names));
            current = next;
        }
    }
    // Obsidian already indexes visible files. Only reuse the last disk listing
    // while that entire set still agrees, and expire it for hidden files.
    private async paths() {
        const root = this.repo.root;
        const visible = new Set(
            this.app.vault
                .getFiles()
                .map((file) => file.path)
                .filter((path) => path.startsWith(root))
        );
        const prev = this.listing;
        if (
            prev &&
            Date.now() < prev.expires &&
            visible.size === prev.visible.size
        ) {
            let same = true;
            for (const path of visible)
                if (!prev.visible.has(path)) {
                    same = false;
                    break;
                }
            if (same) return prev.paths;
        }
        const rev = this.revision;
        const paths = await listFiles(this.app.vault.adapter, root);
        if (rev === this.revision)
            this.listing = { paths, visible, expires: Date.now() + 10000 };
        return paths;
    }
    private async ignores(paths: string[], probe = false) {
        const files = paths.filter(
            (path) => path === ".gitignore" || path.endsWith("/.gitignore")
        );
        const a = this.app.vault.adapter;
        const exclude = ".git/info/exclude";
        const ignores: [string, ArrayBuffer][] = [];
        await batch([...files, exclude], async (names) => {
            const contents = await Promise.all(
                names.map((path) =>
                    probe || path === exclude
                        ? read(a, this.repo.root + path)
                        : a.readBinary(this.repo.root + path)
                )
            );
            contents.forEach((bytes, i) => {
                if (bytes !== null) ignores.push([names[i]!, bytes]);
            });
        });
        return ignores;
    }
    private stamp(path: string) {
        const stat = this.app.vault.getFileByPath(this.repo.root + path)?.stat;
        return stat?.mtime ? [stat.mtime, stat.ctime, stat.size].join(":") : "";
    }
    async status(dir?: string, allowPending = false): Promise<Status> {
        if (!this.verification && Date.now() >= this.auditAt) this.audit();
        for (let attempt = 0; attempt < 3; attempt++) {
            const rev = this.revision;
            const dirty = this.changed;
            this.changed = new Set();
            let result;
            try {
                result = await this.scan(dir, allowPending, rev, dirty);
            } finally {
                if (!result) for (const path of dirty) this.changed.add(path);
            }
            if (result && !this.changed.size && rev === this.revision) {
                if (this.verification && !this.remaining)
                    this.finishVerification();
                if (this.remaining) result.verifying = true;
                return result;
            }
        }
        throw Error("Files kept changing during the Git scan. Please retry.");
    }
    private async scan(
        dir: string | undefined,
        allowPending: boolean,
        revision: number,
        dirty: Set<string>
    ): Promise<Status | undefined> {
        const start = performance.now();
        // Only bootstrap the private worker in parallel. Read mutable Git
        // metadata after listing. Drain both tasks before releasing the queue.
        const [listing, startup] = await Promise.allSettled([
            this.paths(),
            this.repo.startWorker(),
        ]);
        if (listing.status === "rejected") throw listing.reason;
        if (startup.status === "rejected") throw startup.reason;
        if (this.disposed) throw Error("Git manager unloaded");
        const paths = listing.value;
        const listed = performance.now();
        if (paths.some((p) => /(^|\/)\.gitattributes$/.test(p)))
            throw Error("Git attributes require the standard backend.");
        const [attributes, ignores] = await Promise.allSettled([
            this.app.vault.adapter.exists(
                this.repo.root + ".git/info/attributes"
            ),
            this.ignores(paths),
        ]);
        if (attributes.status === "rejected") throw attributes.reason;
        if (attributes.value)
            throw Error("Git attributes require the standard backend.");
        if (ignores.status === "rejected") throw ignores.reason;
        const { indexEntries, stagedFiles, untracked } =
            await this.repo.inspect(paths, ignores.value);
        const inspected = performance.now();
        const files = new Set(paths);
        const working = new Map<string, string>();
        const pending: string[] = [];
        const next = new Map<string, Stamp>();
        const stamps = new Map<string, string>();
        // A preview may omit unknown files only while they are explicitly
        // queued. Keep previously detected changes visible on every refresh.
        const deferred = new Map(this.verification);
        const priority = new Set<string | undefined>();
        if (allowPending) {
            const workspace = this.app.workspace;
            priority.add(workspace.getActiveFile()?.path);
            for (const path of workspace.getLastOpenFiles().slice(0, 4))
                priority.add(path);
        }
        const cold = this.firstScan && indexEntries.size > 64;
        for (const [path, id] of indexEntries) {
            safe(path);
            if (!files.has(path)) {
                if (await this.app.vault.adapter.exists(this.repo.root + path))
                    throw Error(
                        "Vault listing incomplete. Refusing to stage missing files."
                    );
                deferred.delete(path);
                working.set(path, "D");
                continue;
            }
            const stamp = this.stamp(path);
            const old = this.cache.get(path);
            const defer =
                allowPending &&
                stamp &&
                !dirty.has(path) &&
                !priority.has(this.repo.root + path) &&
                !stagedFiles.has(path);
            const modified = this.modified.get(path);
            if (defer && modified?.[0] === stamp && modified[1] !== id) {
                working.set(path, "M");
                continue;
            }
            this.modified.delete(path);
            if (
                stamp &&
                old?.[0] === stamp &&
                old[1] === id &&
                !dirty.has(path) &&
                (defer || !deferred.has(path))
            ) {
                next.set(path, old);
                this.hits++;
            } else {
                const size = this.app.vault.getFileByPath(this.repo.root + path)
                    ?.stat.size;
                checkSize(size ?? 0);
                const unknown =
                    cold &&
                    (!this.pendingOnOpen || this.pendingOnOpen.has(path));
                if (defer && !old && (unknown || deferred.has(path))) {
                    deferred.set(path, [stamp, id]);
                } else {
                    deferred.delete(path);
                    pending.push(path);
                    stamps.set(path, stamp);
                }
            }
        }
        await this.compare(pending, (path, hash) => {
            const stamp = stamps.get(path)!;
            if (stamp !== this.stamp(path)) this.dirty(this.repo.root + path);
            else if (hash !== indexEntries.get(path)) {
                working.set(path, "M");
                if (allowPending && stamp && deferred.size)
                    this.modified.set(path, [stamp, hash]);
            } else if (stamp) next.set(path, [stamp, hash]);
        });
        for (const path of this.changed) next.delete(path);
        // A resume during hashing invalidates this snapshot. Never publish
        // hashes from the interrupted pass into the new verification queue.
        if (this.revision !== revision) return;
        this.firstScan = false;
        this.pendingOnOpen = undefined;
        for (const path of deferred.keys())
            if (!indexEntries.has(path) || this.changed.has(path))
                deferred.delete(path);
        if (deferred.size || this.verification) this.verification = deferred;
        const changed =
            next.size !== this.cache.size ||
            pending.some((path) => next.has(path));
        this.cache = next;
        if (changed || cold) this.persistSoon();
        for (const path of untracked)
            working.set(path, stagedFiles.get(path) === "D" ? "A" : "U");
        const all: FileStatusResult[] = [];
        for (const path of new Set([
            ...working.keys(),
            ...stagedFiles.keys(),
        ])) {
            if (
                dir &&
                dir !== "." &&
                path !== dir &&
                !path.startsWith(dir.replace(/\/$/, "") + "/")
            )
                continue;
            const workingDir = working.get(path) ?? " ";
            all.push({
                path,
                vaultPath: this.repo.root + path,
                index:
                    stagedFiles.get(path) ?? (workingDir === "U" ? "U" : " "),
                workingDir,
            });
        }
        all.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
        this.profile.push(
            [
                listed - start,
                inspected - listed,
                performance.now() - inspected,
            ].map((n) => Math.round(n * 10) / 10)
        );
        if (this.profile.length > 20) this.profile.shift();
        return {
            all,
            changed: all.filter((f) => f.workingDir !== " "),
            staged: all.filter((f) => f.index !== " " && f.index !== "U"),
            conflicted: [],
            conflictedOutsideVault: 0,
            stagedOutsideVault: 0,
        };
    }
    async stage(paths: string[], expectedDeletions?: Set<string>) {
        const input = await this.stageInput(paths, expectedDeletions);
        if (input) await this.repo.execute("stage", input);
    }
    async stageInput(paths: string[], expectedDeletions?: Set<string>) {
        if (!paths.length) return;
        const a = this.app.vault.adapter;
        const names = new Set<string>([".gitignore"]);
        for (const path of paths) {
            safe(path);
            const parts = path.split("/");
            for (let i = 1; i < parts.length; i++)
                names.add(parts.slice(0, i).join("/") + "/.gitignore");
        }
        const files: [string, Bytes][] = [];
        let total = 0;
        const selected = async (path: string): Promise<Bytes> => {
            const full = this.repo.root + path;
            // Direct reads of selected files fail closed on disappearance.
            // Single-file staging still needs to discover deletions.
            if (!expectedDeletions || expectedDeletions.has(path)) {
                if (!(await a.exists(full))) return null;
                if (expectedDeletions)
                    throw Error(
                        "File appeared during staging. Refresh and retry."
                    );
            }
            checkSize(this.app.vault.getFileByPath(full)?.stat.size ?? 0);
            const bytes = await a.readBinary(full);
            if (!bytes)
                throw Error(
                    "File disappeared during staging. Refresh and retry."
                );
            const size = bytes.byteLength;
            checkSize(size);
            total += size;
            if (total > 32 * 1024 * 1024)
                throw Error(
                    "Stage fewer than 32 MiB at a time in the experimental backend."
                );
            return bytes;
        };
        while (files.length < paths.length) {
            const { names: group } = this.fileBatch(paths, files.length, 8);
            const contents = await readAll(group, selected);
            group.forEach((path, i) => {
                files.push([path, contents[i]!]);
                this.dirty(this.repo.root + path);
            });
        }
        // An ignore rule may change while large selected files are loading.
        return { files, ignores: await this.ignores([...names], true) };
    }
}
