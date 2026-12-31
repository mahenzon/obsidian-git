import type { App, DataAdapter } from "obsidian";
import { sha256 } from "js-sha256";

export type Bytes = ArrayBuffer | null;
export type Files = Map<string, Bytes>;
export const objectPath =
    /^\.git\/objects\/(?:[0-9a-f]{2}\/[0-9a-f]{38}|pack\/pack-[0-9a-f]{40}\.(?:idx|pack))$/;
export function safe(path: string) {
    // Reject control characters before crossing into C or the vault adapter.
    if (
        !path ||
        /[\\:\p{Cc}]/u.test(path) ||
        path
            .split("/")
            .some(
                (part) =>
                    !part ||
                    /[. ]$/.test(part) ||
                    part.trim() !== part ||
                    part.toLowerCase() === ".git"
            )
    )
        throw Error("Unsupported Git path. Use the standard backend.");
    return path;
}
export function rootPrefix(base: string) {
    return base ? safe(base) + "/" : "";
}
export function equal(a: Bytes, b: Bytes) {
    if (a === b) return true;
    if (!a || !b || a.byteLength !== b.byteLength) return false;
    const n = a.byteLength >>> 2;
    const left = new Uint32Array(a, 0, n),
        right = new Uint32Array(b, 0, n);
    for (let i = 0; i < n; i++) if (left[i] !== right[i]) return false;
    const tail = new Uint8Array(b, n * 4);
    return new Uint8Array(a, n * 4).every((v, i) => v === tail[i]);
}
export async function read(adapter: DataAdapter, path: string): Promise<Bytes> {
    return (await adapter.exists(path)) ? adapter.readBinary(path) : null;
}
// Group by estimated bytes. A single large or unknown-size read runs alone.
export const batchBytes = 4 * 1024 * 1024;
export function readBatch<T>(
    items: T[],
    offset: number,
    limit: number,
    sizeOf: (item: T) => number
) {
    const names: T[] = [];
    let size = 0;
    while (offset < items.length && names.length < limit) {
        const item = items[offset++]!;
        const bytes = sizeOf(item);
        if (names.length && size + bytes > batchBytes) break;
        names.push(item);
        size += bytes;
    }
    return { names, size };
}

// Keep the manager queue occupied until every read settles, even on failure.
export async function readAll<T, R>(items: T[], fn: (item: T) => Promise<R>) {
    if (items.length === 1) return [await fn(items[0]!)];
    const results = await Promise.allSettled(items.map(fn));
    return results.map((r) => {
        if (r.status === "rejected") throw r.reason;
        return r.value;
    });
}
export function digest(data: Bytes) {
    return data === null ? null : sha256(data);
}
type Change = { path: string; before: Bytes; after: Bytes };
type RecordSet = { changes: Change[]; guards: [string, string | null][] };

function order(path: string) {
    if (objectPath.test(path)) return path.endsWith(".idx") ? 1 : 0;
    if (!path.startsWith(".git/")) return 2;
    if (path === ".git/index") return 3;
    if (path.startsWith(".git/refs/heads/")) return 5;
    return 4;
}

export function plan(
    updates: Files,
    preimages: Files,
    original: Files,
    configDir: string
): RecordSet {
    const changes: Change[] = [];
    const seen = new Set<string>();
    for (const [path, after] of updates) {
        const key = path.normalize("NFC").toLowerCase();
        if (seen.has(key)) throw Error("Case or Unicode path collision");
        seen.add(key);
        if (preimages.has(path)) {
            safe(path);
            if (
                [configDir, ".obsidian", ".trash"].some(
                    (dir) =>
                        key === dir.toLowerCase() ||
                        key.startsWith(dir.toLowerCase() + "/")
                )
            )
                throw Error("Pull would modify protected vault settings");
        } else if (
            !objectPath.test(path) &&
            !(
                original.has(path) &&
                (path === ".git/index" || path.startsWith(".git/refs/"))
            )
        ) {
            throw Error("Unexpected Git metadata");
        }
        const before = preimages.has(path)
            ? preimages.get(path)!
            : (original.get(path) ?? null);
        if (!equal(before, after)) changes.push({ path, before, after });
    }
    changes.sort((a, b) => order(a.path) - order(b.path));
    const guards: [string, string | null][] = [];
    const written = new Set(changes.map((change) => change.path));
    for (const [path, data] of original)
        if (!written.has(path)) guards.push([path, digest(data)]);
    return { changes, guards };
}

// The recovery record is keyed by a stable device-local vault identity.
// A second, asynchronously flushed localStorage key can be lost on process
// death. Never load a list of writes supplied by a cloned repository.
const pending = new Set<string>();
// A reloaded manager can begin recovery while its predecessor is still
// applying the same record. Serialize the whole operation, including cleanup.
const localLocks = new Map<string, Promise<void>>();
async function exclusive(id: string, fn: () => Promise<void>) {
    if (globalThis.navigator?.locks)
        return navigator.locks.request("obsidian-git:journal:" + id, fn);
    const previous = localLocks.get(id) ?? Promise.resolve();
    const operation = previous.then(fn, fn);
    localLocks.set(id, operation);
    try {
        await operation;
    } finally {
        if (localLocks.get(id) === operation) localLocks.delete(id);
    }
}
function openStorage() {
    return new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open("obsidian-git-wasm-v1", 1);
        req.onupgradeneeded = () => req.result.createObjectStore("writes");
        req.onerror = () =>
            reject(req.error ?? Error("Failed to open recovery storage"));
        req.onsuccess = () => {
            const db = req.result;
            db.onversionchange = () => db.close();
            resolve(db);
        };
    });
}
function transaction(db: IDBDatabase, key: string, value?: RecordSet | null) {
    return new Promise<RecordSet | undefined>((resolve, reject) => {
        const tx = db.transaction(
            "writes",
            value === undefined ? "readonly" : "readwrite",
            { durability: "strict" }
        );
        const store = tx.objectStore("writes");
        const req =
            value === undefined
                ? store.get(key)
                : value === null
                  ? store.delete(key)
                  : store.add(value, key);
        tx.oncomplete = () =>
            resolve(
                value === undefined
                    ? (req.result as RecordSet | undefined)
                    : undefined
            );
        tx.onabort = () =>
            reject(tx.error ?? Error("Recovery storage unavailable"));
    });
}
export function recoveryKey(resource: string, root: string, vault: string) {
    // Obsidian randomizes the resource host and query at every launch.
    const path = new URL(resource).pathname;
    if (!path || path === "/")
        throw Error("Cannot identify Git recovery storage");
    return sha256(JSON.stringify([vault, path, root]));
}
export class Journal {
    writes = 0;
    lastWrite?: {
        validateMs: number;
        openMs: number;
        saveMs: number;
        applyMs: number;
        clearMs: number;
    };
    private readonly adapter: DataAdapter;
    private readonly id: string;
    constructor(
        app: App,
        private root: string
    ) {
        this.adapter = app.vault.adapter;
        this.id = recoveryKey(
            this.adapter.getResourcePath(root + ".git/HEAD"),
            root,
            app.vault.getName()
        );
    }
    get pending() {
        return pending.has(this.id);
    }
    private async guards(record: RecordSet, locksOnly = false) {
        await Promise.all(
            record.guards.map(async ([path, hash]) => {
                if (
                    locksOnly &&
                    path !== ".git/HEAD" &&
                    !path.endsWith(".lock")
                )
                    return;
                const name = this.root + path;
                if (
                    hash === null
                        ? await this.adapter.exists(name)
                        : digest(await this.adapter.readBinary(name)) !== hash
                )
                    throw Error(
                        "Repository changed during sync. Stopped before overwriting it."
                    );
            })
        );
    }
    private async validate(record: RecordSet, recovering: boolean) {
        await this.guards(record);
        // Only preflight reads can overlap. Apply rechecks each file in order.
        for (let i = 0; i < record.changes.length;) {
            const { names } = readBatch(
                record.changes,
                i,
                8,
                ({ before, after }) =>
                    Math.max(before?.byteLength ?? 0, after?.byteLength ?? 0)
            );
            await readAll(names, (change) => this.check(change, recovering));
            i += names.length;
        }
    }
    private async check({ path, before, after }: Change, recovering: boolean) {
        const name = this.root + path;
        const current =
            before !== null && after !== null
                ? await this.adapter.readBinary(name)
                : await read(this.adapter, name);
        if ((recovering || objectPath.test(path)) && equal(current, after))
            return false;
        if (!equal(current, before))
            throw Error(
                "Concurrent change at " +
                    path +
                    ". Preserved the current file. Check the repository before retrying."
            );
        return true;
    }
    async commit(record: RecordSet) {
        if (!record.changes.length) return;
        return exclusive(this.id, () => this.write(record));
    }
    private async write(record: RecordSet) {
        if (this.pending)
            throw Error("Restart Obsidian to recover an interrupted Git write");
        const start = performance.now();
        await this.validate(record, false);
        const validated = performance.now();
        const db = await openStorage();
        try {
            const opened = performance.now();
            // The same connection serves two separate durable transactions.
            // Never install a file until the insert transaction has completed.
            await transaction(db, this.id, record);
            this.writes++;
            pending.add(this.id);
            const saved = performance.now();
            await this.apply(record);
            const applied = performance.now();
            await this.clear(db);
            const ms = (n: number) => Math.round(n * 10) / 10;
            this.lastWrite = {
                validateMs: ms(validated - start),
                openMs: ms(opened - validated),
                saveMs: ms(saved - opened),
                applyMs: ms(applied - saved),
                clearMs: ms(performance.now() - applied),
            };
        } finally {
            db.close();
        }
    }
    recover() {
        return exclusive(this.id, () => this.replay());
    }
    private async replay() {
        const db = await openStorage();
        try {
            const record = await transaction(db, this.id);
            if (!record) return;
            pending.add(this.id);
            await this.validate(record, true);
            await this.apply(record);
            await this.clear(db);
        } finally {
            db.close();
        }
    }
    private async clear(db: IDBDatabase) {
        await transaction(db, this.id, null);
        pending.delete(this.id);
    }
    private async apply(record: RecordSet) {
        const a = this.adapter;
        const ensured = new Set<string>();
        let phase = 0;
        for (const change of record.changes) {
            const next = order(change.path);
            const path = this.root + change.path;
            if (change.after !== null && change.before === null) {
                const parts = path.split("/");
                for (let i = 1; i < parts.length; i++) {
                    const dir = parts.slice(0, i).join("/");
                    if (ensured.has(dir)) continue;
                    if (!(await a.exists(dir))) await a.mkdir(dir);
                    ensured.add(dir);
                }
            }
            // Check the full snapshot before the first live write. A lock may
            // also appear while writing notes, the index or tracking refs.
            if (next >= 2 && phase !== next) {
                await this.guards(record, phase >= 2);
                phase = next;
            }
            if (!(await this.check(change, true))) continue;
            if (change.after === null) await a.remove(path);
            else await a.writeBinary(path, change.after);
            if (
                change.after === null
                    ? await a.exists(path)
                    : !equal(await a.readBinary(path), change.after)
            )
                throw Error(
                    "Git write could not be verified. Recovery data retained."
                );
        }
    }
}
