import { describe, expect, it, vi, afterEach } from "vitest";
import type ObsidianGit from "src/main";
import type { App } from "obsidian";
import * as obsidian from "obsidian";
import { exchange, githubUrl } from "src/gitManager/wasm/bridge";
import {
    digest,
    recoveryKey,
    Journal,
    plan,
    safe,
    type Files,
} from "src/gitManager/wasm/storage";

const bytes = (s: string) => new TextEncoder().encode(s).buffer;
const files = (...names: string[]): Files =>
    new Map(names.map((name) => [name, bytes(name)]));
const index = ".git/index";
const ref = ".git/refs/heads/topic";
const object = ".git/objects/ff/" + "a".repeat(38);

describe("WASM file plans", () => {
    it.each([
        "../out",
        "repo/../x",
        "a/./b",
        "/abs",
        "a//b",
        "C:\\file",
        "a\0b",
        ".git/HEAD",
        "x/.GIT/config",
        "foo. ",
        ".git./info",
    ])("refuses ambiguous or escaping path %j", (path) =>
        expect(() => safe(path)).toThrow()
    );
    it("preserves UTF-8 filenames", () =>
        expect(safe("Тест/📖.md")).toBe("Тест/📖.md"));
    it.each([
        ".obsidian/plugins/git/main.js",
        ".trash/note.md",
        ".custom/prefs.json",
    ])("rejects protected checkout %s", (path) => {
        expect(() =>
            plan(files(path), new Map([[path, null]]), new Map(), ".custom")
        ).toThrow("protected");
    });
    it("refuses unrequested metadata and aliases", () => {
        expect(() =>
            plan(files(".git/config"), new Map(), new Map(), ".obsidian")
        ).toThrow("metadata");
        const updates = files("é.md", "e\u0301.md");
        expect(() => plan(updates, updates, new Map(), ".obsidian")).toThrow(
            "collision"
        );
    });
    it("writes objects before content and advances the branch last", () => {
        const original = files(".git/HEAD", ".git/config");
        original.set(ref, bytes("old"));
        original.set(index, bytes("old index"));
        const r = plan(
            files(ref, "note", object, index),
            new Map([["note", null]]),
            original,
            ".obsidian"
        );
        expect(r.changes.map((c) => c.path)).toEqual([
            object,
            "note",
            index,
            ref,
        ]);
        expect(r.guards).toContainEqual([
            ".git/config",
            digest(bytes(".git/config")),
        ]);
        expect(JSON.stringify(r)).not.toContain("old index");
    });
    it("finds the same journal after an Obsidian restart and isolates vaults", () => {
        const path = "app://session-a/vault/Repo/.git/HEAD?1";
        const key = recoveryKey(path, "Repo/", "test");
        expect(
            recoveryKey(
                "app://session-b/vault/Repo/.git/HEAD?2",
                "Repo/",
                "test"
            )
        ).toBe(key);
        expect(recoveryKey(path, "Repo/", "unrelated")).not.toBe(key);
        expect(recoveryKey(path, "Other/", "test")).not.toBe(key);
    });
    it.each(["note", index, ref])(
        "rejects a stale preimage of %s before persisting a journal",
        async (path) => {
            const app = {
                vault: {
                    getName: () => "test",
                    adapter: {
                        getResourcePath: (path: string) =>
                            "app://test/vault/" + path,
                        exists: () => true,
                        readBinary: () => bytes("newer"),
                    },
                },
            } as unknown as App;
            const journal = new Journal(app, "Repo/");
            await expect(
                journal.commit({
                    changes: [
                        { path, before: bytes("old"), after: bytes("next") },
                    ],
                    guards: [],
                })
            ).rejects.toThrow("Concurrent");
            expect(journal.pending).toBe(false);
        }
    );
});

describe("Recovery write boundaries", () => {
    const lock = index + ".lock";
    function setup() {
        const disk = files("note", index, ref);
        const write = vi.fn((path: string, data: ArrayBuffer) => {
            disk.set(path, data);
        });
        const app = {
            vault: {
                getName: () => "test",
                adapter: {
                    getResourcePath: (path: string) =>
                        "app://test/vault/" + path,
                    exists: (path: string) => disk.has(path),
                    readBinary: (path: string) => disk.get(path),
                    writeBinary: write,
                },
            },
        } as unknown as App;
        const journal = new Journal(app, "");
        const record = {
            guards: [[lock, null] as [string, null]],
            changes: ["note", index, ref].map((path) => ({
                path,
                before: bytes(path),
                after: bytes("updated"),
            })),
        };
        return { journal, disk, write, record };
    }
    it.each(["note", index])(
        "checks a new lock after writing %s",
        async (last) => {
            const { journal, disk, write, record } = setup();
            write.mockImplementation((p, data) => {
                disk.set(p, data);
                if (p === last) disk.set(lock, bytes("other client"));
            });
            await expect(journal["apply"](record)).rejects.toThrow(
                "Repository changed"
            );
            expect(disk.get(ref)).toEqual(bytes(ref));
            if (last === "note") expect(disk.get(index)).toEqual(bytes(index));
        }
    );
    it("drains preflight reads on a conflict before releasing the journal", async () => {
        const { journal, record, write } = setup();
        let finished = false;
        const check = vi.spyOn(
            journal as unknown as { check: () => Promise<boolean> },
            "check"
        );
        check
            .mockRejectedValueOnce(Error("conflict"))
            .mockImplementationOnce(async () => {
                await new Promise((resolve) => setTimeout(resolve, 1));
                finished = true;
                return true;
            });
        await expect(journal.commit(record)).rejects.toThrow("conflict");
        expect(check).toHaveBeenCalledTimes(3);
        expect(finished).toBe(true);
        expect(write).not.toHaveBeenCalled();
        expect(journal.pending).toBe(false);
    });
    it("detects corrupt writes before advancing the index", async () => {
        const { journal, disk, write, record } = setup();
        write.mockImplementationOnce((p) => {
            disk.set(p, bytes("truncated"));
        });
        await expect(journal["apply"](record)).rejects.toThrow(
            "could not be verified"
        );
        expect(disk.get(index)).toEqual(bytes(index));
        expect(write).toHaveBeenCalledOnce();
    });
});

describe("Durable recovery transactions", () => {
    afterEach(() => vi.unstubAllGlobals());
    function storage(failure: "add" | "delete" | undefined) {
        let saved: unknown;
        const close = vi.fn();
        const ops: string[] = [];
        const transaction = vi.fn(
            (_name: string, _mode: string, options: IDBTransactionOptions) => {
                expect(options.durability).toBe("strict");
                const run = (op: string, value?: unknown) => {
                    ops.push(op);
                    queueMicrotask(() => {
                        if (failure === op) {
                            failure = undefined;
                            tx.onabort();
                        } else {
                            if (op !== "get") saved = value;
                            tx.oncomplete();
                        }
                    });
                    return { result: saved };
                };
                const tx = {
                    objectStore: () => ({
                        get: () => run("get"),
                        add: (value: unknown) => run("add", value),
                        delete: () => run("delete"),
                    }),
                    oncomplete: () => {},
                    onabort: () => {},
                };
                return tx;
            }
        );
        const open = vi.fn(() => {
            const req = { result: { transaction, close }, onsuccess: () => {} };
            queueMicrotask(() => req.onsuccess());
            return req;
        });
        vi.stubGlobal("indexedDB", { open });
        const data = files();
        const exists = vi.fn((p: string) => data.has(p) || p === "dir");
        const write = vi.fn((p: string, v: ArrayBuffer) => {
            expect(saved).toBeDefined();
            data.set(p, v);
        });
        const app = {
            vault: {
                getName: () => "database test",
                adapter: {
                    getResourcePath: (p: string) => "app://test/vault/" + p,
                    exists,
                    writeBinary: write,
                    readBinary: (p: string) => data.get(p),
                },
            },
        } as unknown as App;
        const journal = new Journal(app, "");
        const record = {
            changes: ["dir/one", "dir/two"].map((path) => ({
                path,
                before: null,
                after: bytes(path),
            })),
            guards: [],
        };
        return { journal, record, open, close, write, ops, exists, app };
    }
    it("opens once, checks shared directories once and keeps both durability boundaries", async () => {
        const { journal, record, open, close, ops, exists } =
            storage(undefined);
        await journal.commit(record);
        expect(ops).toEqual(["add", "delete"]);
        expect(open).toHaveBeenCalledOnce();
        expect(close).toHaveBeenCalledOnce();
        expect(exists.mock.calls.filter(([p]) => p === "dir")).toHaveLength(1);
        expect(journal.pending).toBe(false);
        expect(journal.lastWrite?.clearMs).toBeGreaterThanOrEqual(0);
    });
    it("queues another manager's recovery until the active commit clears its record", async () => {
        const { journal, record, app, open, ops } = storage(undefined);
        const replacement = new Journal(app, "");
        let release!: () => void;
        const apply = journal["apply"].bind(journal);
        journal["apply"] = async (changes) => {
            await new Promise<void>((resolve) => {
                release = resolve;
            });
            await apply(changes);
        };
        const writing = journal.commit(record);
        await vi.waitFor(() => expect(release).toBeDefined());
        const replay = replacement.recover();
        await new Promise((resolve) => setTimeout(resolve, 5));
        expect(open).toHaveBeenCalledOnce();
        release();
        await Promise.all([writing, replay]);
        expect(ops).toEqual(["add", "delete", "get"]);
        expect(journal.pending).toBe(false);
    });
    it("closes after an aborted insert without touching disk", async () => {
        const { journal, record, close, write } = storage("add");
        await expect(journal.commit(record)).rejects.toThrow("unavailable");
        expect(write).not.toHaveBeenCalled();
        expect(journal.pending).toBe(false);
        expect(close).toHaveBeenCalledOnce();
    });
    it("retains the record on cleanup failure and recovers without duplicate writes", async () => {
        const { journal, record, open, close, write, ops } = storage("delete");
        await expect(journal.commit(record)).rejects.toThrow("unavailable");
        expect(journal.pending).toBe(true);
        await journal.recover();
        expect(ops).toEqual(["add", "delete", "get", "delete"]);
        expect(journal.pending).toBe(false);
        expect(write).toHaveBeenCalledTimes(2);
        expect(open).toHaveBeenCalledTimes(2);
        expect(close).toHaveBeenCalledTimes(2);
    });
});

describe("GitHub transport", () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });
    const url = "https://github.com/example/repo";
    const host = {
        gitServerPassword: { get: () => "test-secret" },
        localStorage: { getUsername: () => "tester" },
    } as unknown as ObsidianGit;
    it.each([
        "http://github.com/a/b",
        "https://github.com.other/a/b",
        "https://user@github.com/a/b",
        "https://github.com/example/..",
        "https://github.com/a/b?q",
        "file:///tmp/x",
    ])("rejects %s", (value) => expect(() => githubUrl(value)).toThrow());
    it.each([1, 2, 3, 4])(
        "sends a scoped smart HTTP request on action %d",
        async (action) => {
            const req = vi.spyOn(obsidian, "requestUrl").mockResolvedValue({
                status: 200,
                arrayBuffer: bytes("ok"),
            } as obsidian.RequestUrlResponse);
            const body = bytes("pack");
            await exchange(host, url, action, body);
            const service =
                action <= 2 ? "git-upload-pack" : "git-receive-pack";
            expect(req).toHaveBeenCalledWith(
                expect.objectContaining({
                    url:
                        url +
                        ".git/" +
                        (action % 2 ? "info/refs?service=" : "") +
                        service,
                    headers: expect.objectContaining({
                        Authorization: "Basic " + btoa("tester:test-secret"),
                    }) as unknown,
                    method: action % 2 ? "GET" : "POST",
                    body: action % 2 ? undefined : body,
                })
            );
        }
    );
    it("stops a denied push without automatic retry or response contents", async () => {
        const req = vi
            .spyOn(obsidian, "requestUrl")
            .mockResolvedValue({ status: 403 } as obsidian.RequestUrlResponse);
        await expect(exchange(host, url, 4, bytes("pack"))).rejects.toThrow(
            "authentication failed"
        );
        expect(req).toHaveBeenCalledTimes(1);
    });
});
