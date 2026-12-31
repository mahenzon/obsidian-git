import type { App } from "obsidian";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Repository } from "src/gitManager/wasm/repository";
import type { IsomorphicGit } from "src/gitManager/isomorphicGit";
import { WasmGit } from "src/gitManager/wasm/manager";
import { IntegrationConflict, type Bridge } from "src/gitManager/wasm/bridge";
import { Worktree } from "src/gitManager/wasm/worktree";

function fixture(count = 1) {
    const notes = Array.from({ length: count }, (_, i) => ({
        path: i + ".md",
        stat: { mtime: 10, ctime: 1, size: 1 },
    }));
    const disk = new Map(notes.map((f) => [f.path, "a"]));
    const saved = new Map<string, unknown>();
    const adapter = {
        exists: (name: string) => disk.has(name),
        list: vi.fn(() => ({ files: [...disk.keys()], folders: [] })),
        readBinary: vi.fn(
            (p: string): ArrayBuffer | Promise<ArrayBuffer> =>
                new TextEncoder().encode(disk.get(p)).buffer
        ),
    };
    const workspace = {
        getActiveFile: vi.fn((): { path: string } | null => null),
        getLastOpenFiles: vi.fn((): string[] => []),
    };
    const app = {
        workspace,
        vault: {
            adapter,
            getFiles: () => notes,
            getFileByPath: (name: string) => notes.find((n) => n.path === name),
        },
        saveLocalStorage: (k: string, v: unknown) =>
            saved.set(k, structuredClone(v)),
        loadLocalStorage: (k: string) => structuredClone(saved.get(k)),
    } as unknown as App;
    const indexEntries = new Map(notes.map((n) => [n.path, "a".repeat(40)]));
    const hashes = vi.fn((files: ArrayBuffer[]): string[] | Promise<string[]> =>
        files.map((b) => new TextDecoder().decode(b).repeat(40))
    );
    const startWorker = vi.fn(() => Promise.resolve());
    const repo = {
        root: "",
        startWorker,
        inspect: () => ({
            indexEntries,
            stagedFiles: new Map(),
            untracked: [],
        }),
        hashes,
    } as unknown as Repository;
    return {
        open: () => new Worktree(app, repo),
        startWorker,
        disk,
        adapter,
        indexEntries,
        hashes,
        notes,
        workspace,
        note: notes[0]!,
    };
}
afterEach(() => vi.useRealTimers());

describe("Mobile file verification", () => {
    it("stages only the selected directory, leaving other edits for a vault-wide command", async () => {
        const { open, disk, indexEntries, adapter } = fixture(100);
        for (const path of ["a/edit.md", "a/gone.md", "ab/other.md"]) {
            indexEntries.set(path, "a".repeat(40));
            if (!path.includes("gone")) disk.set(path, "b");
        }
        const tree = open();
        const execute = vi.fn();
        const manager = Object.assign(Object.create(WasmGit.prototype), {
            tree,
            repo: { journal: { pending: false }, execute },
            tail: Promise.resolve(),
        }) as WasmGit;
        await manager.stageAll({ dir: "a" });
        expect(execute).toHaveBeenCalledWith("stage", {
            files: [
                ["a/edit.md", new TextEncoder().encode("b").buffer],
                ["a/gone.md", null],
            ],
            ignores: [],
        });
        expect(adapter.readBinary.mock.calls.map(([p]) => p)).toEqual([
            "a/edit.md",
            "a/edit.md",
        ]);
        expect((await tree.status()).changed.map((f) => f.path)).toEqual([
            "a/edit.md",
            "a/gone.md",
            "ab/other.md",
        ]);
        tree.dispose();
    });
    it("rechecks the children of a replaced folder, but keeps verified siblings", async () => {
        const { open, disk, hashes, indexEntries, notes } = fixture(100);
        const t = open();
        const path = "inbox/a.md";
        notes.push({ path, stat: { ...notes[0]!.stat } });
        disk.set(path, "a");
        indexEntries.set(path, "a".repeat(40));
        await t.status();
        const before = t.reads;
        t.audit();
        const hash = hashes.getMockImplementation()!;
        hashes.mockImplementationOnce(hash).mockImplementationOnce((files) => {
            disk.set(path, "b");
            t.dirty("inbox", true);
            return files.map(() => "a".repeat(40));
        });
        expect((await t.status()).changed.map((f) => f.path)).toEqual([path]);
        expect(t.reads - before).toBe(102);
        disk.set(path, "a");
        await t.status();
        t.flush();
        disk.set(path, "b");
        t.dirty("inbox", true);
        t.dispose();
        const reopened = open();
        expect((await reopened.status()).changed.map((f) => f.path)).toEqual([
            path,
        ]);
        expect(reopened.reads).toBe(1);
        reopened.dispose();
    });
    it("uses the current hidden ignore bytes once per scan, including when rules change", async () => {
        const { open, disk, adapter, indexEntries } = fixture(1);
        const t = open();
        disk.set(".gitignore", "a");
        indexEntries.set(".gitignore", "a".repeat(40));
        expect((await t.status()).all).toHaveLength(0);
        disk.set(".gitignore", "b");
        expect((await t.status()).changed.map((f) => f.path)).toEqual([
            ".gitignore",
        ]);
        expect(
            adapter.readBinary.mock.calls.filter(([p]) => p === ".gitignore")
        ).toHaveLength(2);
        t.dispose();
    });
    it("confirms a disappearing file with a new listing before reporting a deletion", async () => {
        const { open, disk, adapter } = fixture(4);
        const t = open();
        adapter.readBinary.mockImplementationOnce((path) => {
            disk.delete(path);
            throw Error("missing");
        });
        const result = await t.status();
        expect(adapter.list).toHaveBeenCalledTimes(2);
        expect(result.changed.map((f) => [f.path, f.workingDir])).toEqual([
            ["0.md", "D"],
        ]);
        t.dirty("1.md");
        adapter.readBinary.mockRejectedValueOnce(Error("permission denied"));
        await expect(t.status()).rejects.toThrow("permission denied");
        t.dispose();
    });
    it("retains audit deadlines after checking only a single path", async () => {
        vi.useFakeTimers();
        const { open, disk } = fixture(80);
        const t = open();
        await t.status("0.md");
        disk.set("0.md", "b");
        vi.advanceTimersByTime(301000);
        expect((await t.status("0.md")).changed.map((f) => f.path)).toEqual([
            "0.md",
        ]);
        expect(t.reads).toBe(2);
        expect((await t.status(undefined, true)).verifying).toBe(true);
        t.dispose();
    });
    it("drains only outstanding slots on resume and rechecks every file against the new audit", async () => {
        const { open, adapter, disk } = fixture(400);
        const t = open();
        adapter.readBinary.mockImplementationOnce(async (path) => {
            await Promise.resolve();
            disk.set(path, "b");
            t.audit();
            return new TextEncoder().encode("a").buffer;
        });
        expect((await t.status()).changed.map((f) => f.path)).toEqual(["0.md"]);
        expect(adapter.readBinary).toHaveBeenCalledTimes(416);
        t.dispose();
    });
    it("reads only the requested subtree and keeps unrelated cold files unverified", async () => {
        const { open, notes, disk, indexEntries, adapter } = fixture(100);
        for (const [i, path] of [
            "notes/a.md",
            "notes/sub/b.md",
            "notes-old/c.md",
        ].entries()) {
            const note = notes[i]!;
            disk.delete(note.path);
            indexEntries.delete(note.path);
            note.path = path;
            disk.set(path, "b");
            indexEntries.set(path, "a".repeat(40));
        }
        const t = open();
        t.dirty("notes-old/c.md");
        const folder = await t.status("notes/");
        expect(folder.changed.map((r) => r.path)).toEqual([
            "notes/a.md",
            "notes/sub/b.md",
        ]);
        expect(folder.verifying).toBeUndefined();
        expect(adapter.readBinary.mock.calls.map(([p]) => p)).toEqual([
            "notes/a.md",
            "notes/sub/b.md",
        ]);
        const preview = await t.status(undefined, true);
        expect(preview.verifying).toBe(true);
        expect(preview.changed.map((r) => r.path)).toContain("notes-old/c.md");
        disk.set("99.md", "b");
        expect((await t.status()).changed.map((r) => r.path)).toContain(
            "99.md"
        );
        t.dispose();
    });
    it("does not consume an unrelated audit or report a scoped command as provisional", async () => {
        const { open, disk } = fixture(100);
        const t = open();
        await t.status();
        disk.set("99.md", "b");
        t.audit();
        expect((await t.status("1.md")).verifying).toBeUndefined();
        expect(t.reads).toBe(101);
        expect(t.remaining).toBe(99);
        expect((await t.status()).changed.map((r) => r.path)).toEqual([
            "99.md",
        ]);
        expect(t.reads).toBe(200);
        t.dispose();
    });
    it("relists on a new file without re-reading all verified notes or losing a same-stamp edit", async () => {
        const { open, disk, hashes, adapter } = fixture(200);
        const t = open();
        await t.status();
        t.audit();
        hashes.mockImplementationOnce((files) => {
            disk.set("new.md", "a");
            t.dirty("new.md", true);
            disk.set("0.md", "b");
            t.dirty("0.md");
            return files.map(() => "a".repeat(40));
        });
        const before = t.reads;
        const result = await t.status();
        expect(result.changed.map((r) => r.path)).toEqual(["0.md"]);
        expect(adapter.list).toHaveBeenCalledTimes(3);
        expect(t.reads - before).toBe(201);
        expect(t.remaining).toBe(0);
        t.dispose();
    });
    it("stops an obsolete scan after its in-flight batches when a new audit starts", async () => {
        const { open, disk, hashes } = fixture(400);
        const t = open();
        hashes.mockImplementationOnce((files) => {
            disk.set("0.md", "b");
            t.audit();
            return files.map(() => "a".repeat(40));
        });
        expect((await t.status()).changed.map((r) => r.path)).toEqual(["0.md"]);
        expect(t.reads).toBeLessThanOrEqual(400 + 192);
        expect(t.reads).toBeGreaterThan(400);
        expect(t.remaining).toBe(0);
        t.dispose();
    });
    it("drains worker startup after a failed listing before allowing another command", async () => {
        const { open, startWorker, adapter, hashes } = fixture();
        const t = open();
        let release!: () => void;
        startWorker.mockImplementationOnce(
            () =>
                new Promise<void>((resolve) => {
                    release = resolve;
                })
        );
        adapter.list.mockImplementationOnce(() => {
            throw Error("listing failed");
        });
        let settled = false;
        const scan = t.status().finally(() => {
            settled = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 1));
        expect(startWorker).toHaveBeenCalledOnce();
        expect(adapter.list).toHaveBeenCalledOnce();
        expect(settled).toBe(false);
        release();
        await expect(scan).rejects.toThrow("listing failed");
        expect(hashes).not.toHaveBeenCalled();
        t.dispose();
    });
    it("checks the latest index after startup and aborts a scan if unloaded", async () => {
        const { open, startWorker, indexEntries, hashes } = fixture();
        const t = open();
        startWorker.mockImplementationOnce(() => {
            indexEntries.set("0.md", "b".repeat(40));
            return Promise.resolve();
        });
        expect((await t.status()).changed[0]?.path).toBe("0.md");
        startWorker.mockImplementationOnce(() =>
            Promise.resolve().then(() => t.dispose())
        );
        await expect(t.status()).rejects.toThrow("unloaded");
        expect(hashes).toHaveBeenCalledOnce();
    });
    it("keeps a slow first scan provisional if the persistence timer fires before classification", async () => {
        vi.useFakeTimers();
        const { open, workspace, hashes } = fixture(200);
        workspace.getActiveFile.mockReturnValue({ path: "0.md" });
        const t = open();
        hashes.mockImplementationOnce(() => {
            vi.advanceTimersByTime(1800);
            return ["a".repeat(40)];
        });
        expect((await t.status(undefined, true)).verifying).toBe(true);
        const u = open();
        expect((await u.status(undefined, true)).verifying).toBe(true);
        expect(u.reads).toBe(1);
        t.dispose();
        u.dispose();
    });
    it("retains a late verification result when closing after a prior timed flush", async () => {
        vi.useFakeTimers();
        const { open, disk } = fixture(200);
        disk.set("33.md", "b");
        const t = open();
        await t.status(undefined, true);
        await t.verifyNext();
        vi.advanceTimersByTime(1600);
        await t.verifyNext();
        t.dispose();
        const u = open();
        const view = await u.status(undefined, true);
        expect(view.verifying).toBe(true);
        expect(view.changed[0]?.path).toBe("33.md");
        expect(u.reads).toBe(1);
        u.dispose();
    });
    it("resumes a partial cold queue without treating unfinished or known modified paths as clean", async () => {
        const { open, disk } = fixture(200);
        disk.set("2.md", "b");
        const t = open();
        await t.status(undefined, true);
        await t.verifyNext();
        t.dispose();
        const u = open();
        const preview = await u.status(undefined, true);
        expect(preview.verifying).toBe(true);
        expect(preview.changed[0]?.path).toBe("2.md");
        expect(u.reads).toBe(1);
        expect(u.remaining).toBe(199);
        expect((await u.status()).changed[0]?.path).toBe("2.md");
        u.dispose();
    });
    it("avoids repeatedly reading known changes during background verification but rechecks for commands", async () => {
        const { open, disk } = fixture(200);
        const t = open();
        disk.set("2.md", "b");
        await t.status(undefined, true);
        await t.verifyNext();
        expect(t.overlaps).toBe(1);
        for (let i = 0; i < 5; i++)
            expect((await t.status(undefined, true)).changed[0]?.path).toBe(
                "2.md"
            );
        expect(t.reads).toBe(32);
        disk.set("2.md", "a");
        expect((await t.status()).changed).toHaveLength(0);
        expect(t.remaining).toBe(0);
        t.dispose();
    });
    it("stages in selection order with bounded reads, isolating unknown and large files", async () => {
        const { open, notes, adapter, disk } = fixture(12);
        const t = open();
        const paths = notes.map((n) => n.path).reverse();
        notes[2]!.stat.size = 5 * 1024 * 1024;
        paths.splice(10, 0, "hidden");
        disk.set("hidden", "a");
        let active = 0,
            peak = 0;
        const overlaps = new Set<string>();
        adapter.readBinary.mockImplementation(async (path) => {
            if (active) overlaps.add(path);
            peak = Math.max(peak, ++active);
            if (path === "11.md" || path === "hidden" || path === "2.md")
                await new Promise((resolve) => setTimeout(resolve, 1));
            else await Promise.resolve();
            active--;
            return new TextEncoder().encode(path).buffer;
        });
        const input = await t.stageInput(paths, new Set());
        expect(peak).toBe(8);
        // The last two ordinary notes also share a read group.
        expect([...overlaps]).toEqual([...paths.slice(1, 8), "0.md"]);
        expect(input?.files.map(([p]) => p)).toEqual(paths);
        expect(
            input?.files.map(([, b]) => new TextDecoder().decode(b!))
        ).toEqual(paths);
        t.dispose();
    });
    it("drains failed staging reads and stops before the next group", async () => {
        const { open, notes, adapter } = fixture(10);
        const t = open();
        let finished = false;
        adapter.readBinary
            .mockRejectedValueOnce(Error("offline"))
            .mockImplementationOnce(async () => {
                await new Promise((resolve) => setTimeout(resolve, 1));
                finished = true;
                return new ArrayBuffer(1);
            });
        await expect(
            t.stageInput(
                notes.map((n) => n.path),
                new Set()
            )
        ).rejects.toThrow("offline");
        expect(finished).toBe(true);
        expect(adapter.readBinary).toHaveBeenCalledTimes(8);
        t.dispose();
    });
    it("enforces staging limits before known oversized reads and after stale size estimates", async () => {
        const { open, note, adapter, disk } = fixture(3);
        const t = open();
        const limit = 16 * 1024 * 1024;
        note.stat.size = limit + 1;
        await expect(t.stageInput(["0.md"], new Set())).rejects.toThrow(
            "16 MiB"
        );
        await expect(t.stageInput(["0.md"])).rejects.toThrow("16 MiB");
        disk.delete("0.md");
        expect((await t.stageInput(["0.md"]))?.files).toEqual([["0.md", null]]);
        disk.set("0.md", "restored");
        expect(adapter.readBinary).not.toHaveBeenCalled();
        note.stat.size = 1;
        adapter.readBinary.mockReturnValueOnce(new ArrayBuffer(limit + 1));
        await expect(t.stageInput(["0.md"])).rejects.toThrow("16 MiB");
        adapter.readBinary
            .mockReturnValueOnce(new ArrayBuffer(limit))
            .mockReturnValueOnce(new ArrayBuffer(limit));
        await expect(t.stageInput([...disk.keys()], new Set())).rejects.toThrow(
            "32 MiB"
        );
        t.dispose();
    });
    it("reads updated ignore rules after collecting the selected file bytes", async () => {
        const { open, disk, adapter } = fixture(1);
        disk.set(".gitignore", "before");
        const read = adapter.readBinary.getMockImplementation()!;
        adapter.readBinary.mockImplementation((p) => {
            if (p === "0.md") disk.set(".gitignore", "0.md");
            return read(p);
        });
        const t = open();
        const staged = await t.stageInput(["0.md"], new Set());
        expect(new TextDecoder().decode(staged?.ignores[0]?.[1])).toBe("0.md");
        t.dispose();
    });
    it("reads selected files directly, handles deletions and preserves fresh ignore rules", async () => {
        const { open, disk, adapter } = fixture(2);
        const t = open();
        const exists = vi.spyOn(adapter, "exists");
        disk.set(".git/info/exclude", "ignored");
        disk.set(".gitignore", "hidden");
        disk.delete("1.md");
        const staged = await t.stageInput(["0.md", "1.md"], new Set(["1.md"]));
        expect(exists).not.toHaveBeenCalledWith("0.md");
        expect(staged?.files[1]).toEqual(["1.md", null]);
        expect(staged?.ignores.map(([name]) => name)).toEqual([
            ".gitignore",
            ".git/info/exclude",
        ]);
        disk.set("1.md", "back");
        await expect(t.stageInput(["1.md"], new Set(["1.md"]))).rejects.toThrow(
            "appeared"
        );
        adapter.readBinary.mockImplementation((p) => {
            if (p === "0.md") throw Error("missing");
            return new TextEncoder().encode("other").buffer;
        });
        await expect(t.stageInput(["0.md"], new Set())).rejects.toThrow(
            "missing"
        );
        t.dispose();
    });
    it("keeps a known edit on warm reopen and preserves dirty priority over an interrupted cold scan", async () => {
        const { open, disk, hashes } = fixture(100);
        disk.set("99.md", "b");
        const t = open();
        t.dirty("99.md");
        hashes.mockImplementationOnce(() => {
            t.audit();
            return ["b".repeat(40)];
        });
        expect((await t.status(undefined, true)).changed[0]?.path).toBe(
            "99.md"
        );
        await t.status();
        t.dispose();
        const reopened = open();
        expect((await reopened.status(undefined, true)).changed[0]?.path).toBe(
            "99.md"
        );
        reopened.dispose();
    });
    it("recovers from a deletion during a background read without ignoring other I/O errors", async () => {
        const { open, adapter, disk } = fixture(100);
        const t = open();
        await t.status(undefined, true);
        adapter.readBinary.mockImplementationOnce((p) => {
            disk.delete(p);
            throw Error("missing");
        });
        expect(await t.verifyNext()).toBe(true);
        expect((await t.status(undefined, true)).changed[0]?.workingDir).toBe(
            "D"
        );
        adapter.readBinary.mockImplementationOnce(() => {
            throw Error("denied");
        });
        await expect(t.verifyNext()).rejects.toThrow("denied");
        expect(t.remaining).toBe(99);
        expect((await t.status()).changed).toHaveLength(1);
        t.dispose();
    });
    it("drains the worker and sibling reads when a prefetched file disappears", async () => {
        const { open, adapter, hashes, disk } = fixture(100);
        const t = open();
        await t.status(undefined, true);
        let finish!: () => void, fail!: () => void;
        const slow = new Promise<ArrayBuffer>((resolve) => {
            finish = () => resolve(new ArrayBuffer(1));
        });
        const failure = new Promise<string[]>((_, reject) => {
            fail = () => reject(Error("worker failed"));
        });
        hashes.mockImplementationOnce(() => failure);
        const read = adapter.readBinary.getMockImplementation()!;
        adapter.readBinary.mockImplementation((p) => {
            if (p === "16.md") return slow;
            if (p === "17.md") {
                disk.delete(p);
                throw Error("gone");
            }
            return read(p);
        });
        let done = false;
        const scan = t.verifyNext().finally(() => {
            done = true;
        });
        await vi.waitFor(() => expect(disk.has("17.md")).toBe(false));
        expect(done).toBe(false);
        fail();
        await new Promise((resolve) => setTimeout(resolve, 1));
        expect(done).toBe(false);
        finish();
        await expect(scan).rejects.toThrow("worker failed");
        expect(t.remaining).toBe(100);
        t.dispose();
    });
    it("bounds simultaneous reads and preserves hash order when reads finish out of order", async () => {
        const { open, adapter, disk } = fixture(120);
        const t = open();
        disk.set("0.md", "b");
        const read = adapter.readBinary.getMockImplementation()!;
        let active = 0,
            peak = 0;
        adapter.readBinary.mockImplementation(async (p) => {
            peak = Math.max(peak, ++active);
            await new Promise((resolve) =>
                setTimeout(resolve, p === "0.md" ? 6 : 1)
            );
            active--;
            return read(p);
        });
        expect((await t.status()).changed.map((row) => row.path)).toEqual([
            "0.md",
        ]);
        expect(peak).toBe(16);
        expect(active).toBe(0);
        t.dispose();
    });
    it("stops refilling slots after disposal", async () => {
        const { open, adapter } = fixture(100);
        const t = open();
        let release!: () => void;
        const wait = new Promise<void>((resolve) => {
            release = resolve;
        });
        adapter.readBinary.mockImplementation(async () => {
            await wait;
            return new ArrayBuffer(1);
        });
        const scan = t.status();
        await vi.waitFor(() =>
            expect(adapter.readBinary).toHaveBeenCalledTimes(16)
        );
        t.dispose();
        release();
        await expect(scan).rejects.toThrow("unloaded");
        expect(adapter.readBinary).toHaveBeenCalledTimes(16);
    });
    it("drains ignore file reads after a sibling fails", async () => {
        const { open, adapter, disk } = fixture();
        const t = open();
        disk.set(".gitignore", "a");
        disk.set("sub/.gitignore", "b");
        let release!: () => void;
        const wait = new Promise<void>((resolve) => {
            release = resolve;
        });
        adapter.readBinary.mockImplementation(async (p) => {
            if (p === ".gitignore") throw Error("denied");
            await wait;
            return new ArrayBuffer(1);
        });
        let done = false;
        const scan = t.status().finally(() => {
            done = true;
        });
        await vi.waitFor(() =>
            expect(adapter.readBinary).toHaveBeenCalledTimes(2)
        );
        expect(done).toBe(false);
        release();
        await expect(scan).rejects.toThrow("denied");
        t.dispose();
    });
    it("prefetches only one batch and keeps the worker serialized", async () => {
        const { open, adapter, hashes, disk } = fixture(200);
        const t = open();
        disk.set("199.md", "b");
        let release!: (ids: string[]) => void;
        hashes.mockImplementationOnce(
            () =>
                new Promise<string[]>((resolve) => {
                    release = resolve;
                })
        );
        const scan = t.status();
        await vi.waitFor(() =>
            expect(adapter.readBinary).toHaveBeenCalledTimes(192)
        );
        expect(hashes).toHaveBeenCalledOnce();
        release(Array<string>(96).fill("a".repeat(40)));
        expect((await scan).changed[0]?.path).toBe("199.md");
        expect(t.overlaps).toBe(2);
        t.dispose();
    });
    it("runs large attachments on their own and never caches a failed read-ahead", async () => {
        const { open, notes, hashes, adapter } = fixture(200);
        const t = open();
        notes[0]!.stat.size = 5 * 1024 * 1024;
        const read = adapter.readBinary.getMockImplementation()!;
        adapter.readBinary.mockImplementation((p) => {
            if (p === "104.md") throw Error("denied");
            return read(p);
        });
        await expect(t.status()).rejects.toThrow("denied");
        expect(hashes.mock.calls[0]![0]).toHaveLength(1);
        adapter.readBinary.mockImplementation(read);
        expect((await t.status()).changed).toHaveLength(0);
        expect(t.hits).toBe(0);
        t.dispose();
    });
    it("previews active, recent and modified notes on cold start and verifies the rest before a command", async () => {
        const { open, disk, workspace } = fixture(100);
        const t = open();
        workspace.getActiveFile.mockReturnValue({ path: "50.md" });
        workspace.getLastOpenFiles.mockReturnValue(["7.md"]);
        for (const i of [7, 42, 50, 99]) disk.set(i + ".md", "b");
        t.dirty("42.md");
        const preview = await t.status(undefined, true);
        expect(preview.verifying).toBe(true);
        expect(preview.changed.map((f) => f.path)).toEqual([
            "42.md",
            "50.md",
            "7.md",
        ]);
        expect(t.reads).toBe(3);
        expect(t.remaining).toBe(97);
        await t.verifyNext();
        expect(t.remaining).toBe(65);
        workspace.getActiveFile.mockReturnValue(null);
        workspace.getLastOpenFiles.mockReturnValue([]);
        expect((await t.status(undefined, true)).changed).toHaveLength(3);
        const final = await t.status();
        expect(final.verifying).toBeUndefined();
        expect(final.changed.map((f) => f.path)).toContain("99.md");
        expect(t.remaining).toBe(0);
        t.dispose();
    });
    it("never persists provisional fingerprints even across a restart", async () => {
        const { open, disk } = fixture(100);
        const t = open();
        await t.status(undefined, true);
        expect(t.reads).toBe(0);
        await t.verifyNext();
        t.dispose();
        disk.set("99.md", "b");
        const reloaded = open();
        expect((await reloaded.status()).changed.map((f) => f.path)).toEqual([
            "99.md",
        ]);
        expect(reloaded.reads).toBe(100);
        reloaded.dispose();
    });
    it("detects a silent edit in the last cold batch and never hides it on another preview", async () => {
        const { open, disk } = fixture(100);
        const t = open();
        disk.set("99.md", "b");
        await t.status(undefined, true);
        while (t.remaining) await t.verifyNext();
        const view = await t.status(undefined, true);
        expect(view.verifying).toBeUndefined();
        expect(view.changed.map((f) => f.path)).toEqual(["99.md"]);
        t.dispose();
    });
    it("discards a scan interrupted by resume without caching stale bytes", async () => {
        const { open, disk, hashes } = fixture();
        const t = open();
        hashes.mockImplementationOnce(() => {
            disk.set("0.md", "b");
            t.audit();
            return ["a".repeat(40)];
        });
        expect((await t.status()).changed).toHaveLength(1);
        expect(t.reads).toBe(2);
        t.dispose();
    });
    it("prioritizes unfinished paths when repeatedly switching applications", async () => {
        const { open, disk } = fixture(40);
        const t = open();
        await t.status();
        t.audit();
        await t.verifyNext();
        disk.set("39.md", "b");
        t.audit();
        expect(await t.verifyNext()).toBe(true);
        expect((await t.status()).changed.map((f) => f.path)).toEqual([
            "39.md",
        ]);
        t.dispose();
    });
    it("bounds a verification batch by data size", async () => {
        const { open, notes } = fixture(3);
        for (const note of notes) note.stat.size = 3 * 1024 * 1024;
        const t = open();
        await t.status();
        t.audit();
        await t.verifyNext();
        expect(t.remaining).toBe(2);
        t.dispose();
    });
    it("does not read deleted paths from an old queue", async () => {
        const { open, notes, adapter, disk } = fixture();
        const t = open();
        await t.status();
        t.audit();
        notes.pop();
        disk.delete("0.md");
        expect(await t.verifyNext()).toBe(true);
        expect(adapter.readBinary).toHaveBeenCalledOnce();
        expect((await t.status()).changed[0]?.workingDir).toBe("D");
        t.dispose();
    });
    it("keeps a failed batch pending until it can be checked", async () => {
        const { open, hashes, disk } = fixture();
        const t = open();
        await t.status();
        t.audit();
        hashes.mockImplementationOnce(() => {
            throw Error("worker unavailable");
        });
        await expect(t.verifyNext()).rejects.toThrow("unavailable");
        expect(t.remaining).toBe(1);
        disk.set("0.md", "b");
        expect((await t.status()).changed).toHaveLength(1);
        t.dispose();
    });
    it("yields between batches and finishes only the remaining files for a command", async () => {
        const { open, disk } = fixture(80);
        const t = open();
        await t.status();
        disk.set("79.md", "b");
        t.audit();
        expect((await t.status(undefined, true)).verifying).toBe(true);
        expect(t.reads).toBe(80);
        expect(await t.verifyNext()).toBe(false);
        expect(t.remaining).toBe(48);
        expect(t.reads).toBe(112);
        const result = await t.status();
        expect(result.changed.map((f) => f.path)).toEqual(["79.md"]);
        expect(t.reads).toBe(160);
        expect(t.remaining).toBe(0);
        t.dispose();
    });
    it("invalidates silent edits in a background batch", async () => {
        const { open, disk } = fixture();
        const t = open();
        await t.status();
        disk.set("0.md", "b");
        t.audit();
        expect(await t.verifyNext()).toBe(true);
        expect(t.remaining).toBe(0);
        expect((await t.status()).changed).toHaveLength(1);
        t.dispose();
    });
    it("evicts dirty cache entries on unload before the next status", async () => {
        const { open, disk } = fixture();
        const t = open();
        await t.status();
        t.flush();
        disk.set("0.md", "b");
        t.dirty("0.md");
        t.dispose();
        const u = open();
        expect((await u.status()).changed).toHaveLength(1);
        u.dispose();
    });
    it("does not reuse a dirty file after an external index update", async () => {
        const { open, disk, indexEntries } = fixture();
        const t = open();
        disk.set("0.md", "b");
        expect((await t.status()).changed).toHaveLength(1);
        indexEntries.set("0.md", "b".repeat(40));
        disk.set("0.md", "c");
        expect((await t.status()).changed).toHaveLength(1);
        t.dispose();
    });
    it("retries if the stamp changes mid-hash even without a vault event", async () => {
        const { open, disk, note, hashes } = fixture();
        const t = open();
        hashes.mockImplementationOnce(() => {
            disk.set("0.md", "b");
            note.stat.mtime++;
            return ["a".repeat(40)];
        });
        expect((await t.status()).changed).toHaveLength(1);
        expect(hashes).toHaveBeenCalledTimes(2);
        t.dispose();
    });
    it("retains the verification deadline and unfinished work across reopen", async () => {
        vi.useFakeTimers();
        const { open, disk } = fixture();
        const a = open();
        await a.status();
        a.dispose();
        vi.advanceTimersByTime(299000);
        const b = open();
        await b.status();
        expect(b.reads).toBe(0);
        vi.advanceTimersByTime(1100);
        expect((await b.status(undefined, true)).verifying).toBe(true);
        b.dispose();
        disk.set("0.md", "b");
        const c = open();
        expect((await c.status()).changed).toHaveLength(1);
        c.dispose();
    });
    it("reuses the listing for existing files and invalidates on structural changes", async () => {
        const { open, adapter } = fixture();
        const t = open();
        await t.status();
        t.dirty("0.md");
        await t.status();
        expect(adapter.list).toHaveBeenCalledOnce();
        t.dirty("0.md", true);
        await t.status();
        expect(adapter.list).toHaveBeenCalledTimes(2);
        t.dispose();
    });
});

describe("Pre-write integration conflicts", () => {
    afterEach(() => vi.unstubAllGlobals());
    async function fail(
        tree: Worktree,
        error: Error,
        interrupted = false,
        resume = false
    ) {
        vi.stubGlobal("document", { hidden: false });
        const trigger = vi.fn();
        const close = vi.fn(),
            journal = { pending: false },
            plugin = { gitReady: true };
        const manager = Object.create(WasmGit.prototype) as WasmGit;
        Object.assign(manager, {
            tree,
            repo: { close, journal },
            tail: Promise.resolve(),
            plugin,
            app: { workspace: { trigger } },
        });
        await expect(
            manager["serial"](() => {
                if (resume) tree.audit();
                journal.pending = interrupted;
                return Promise.reject(error);
            })
        ).rejects.toBe(error);
        expect(close).toHaveBeenCalledOnce();
        expect(plugin.gitReady).toBe(!interrupted);
        return trigger;
    }
    it("resumes existing verification but does not eagerly rescan after a rejected fetch", async () => {
        const t = fixture(80).open();
        await t.status();
        expect(await fail(t, Error("authentication"))).not.toHaveBeenCalled();
        expect(t.remaining).toBe(80);
        await t.status();
        expect(
            await fail(t, new IntegrationConflict(), false, true)
        ).toHaveBeenCalledWith("obsidian-git:refresh");
        expect(t.remaining).toBe(80);
        t.dispose();
    });
    it("keeps the recovery barrier and audits after an interrupted write", async () => {
        const t = fixture(80).open();
        await t.status();
        await fail(t, new IntegrationConflict(), true);
        expect(t.remaining).toBe(80);
        t.dispose();
    });
    it("reuses verified files but still relists and honors same-stamp edits", async () => {
        const { open, adapter, disk } = fixture(80);
        const t = open();
        await t.status();
        disk.set("2.md", "b");
        t.dirty("2.md");
        await fail(t, new IntegrationConflict());
        expect((await t.status()).changed.map((row) => row.path)).toEqual([
            "2.md",
        ]);
        expect(t.reads).toBe(81);
        expect(adapter.list).toHaveBeenCalledTimes(2);
        t.dispose();
    });
    it("retains a partial resume audit across a conflict", async () => {
        const { open, disk } = fixture(80);
        const t = open();
        await t.status();
        t.audit();
        await t.verifyNext();
        disk.set("77.md", "b");
        await fail(t, new IntegrationConflict());
        expect(t.remaining).toBe(48);
        expect((await t.status()).changed[0]?.path).toBe("77.md");
        expect(t.reads).toBe(160);
        t.dispose();
    });
    it("does not mistake matching error text for a pre-write conflict", async () => {
        const { open, disk } = fixture(80);
        const t = open();
        await t.status();
        disk.set("17.md", "b");
        await fail(t, Error(new IntegrationConflict().message));
        expect(t.remaining).toBe(80);
        expect((await t.status()).changed[0]?.path).toBe("17.md");
        t.dispose();
    });
});

describe("WASM index inspection", () => {
    function repository() {
        const bytes = (s: string) => new TextEncoder().encode(s).buffer;
        const disk = new Map([
            [".git/HEAD", "ref: refs/heads/main"],
            [".git/refs/heads/main", "a".repeat(40)],
            [".git/index", "index1"],
            [".git/config", "config1"],
        ]);
        const adapter = {
            stat: vi.fn(() => ({ size: 0 })),
            getResourcePath: (p: string) => "app://test/vault/" + p,
            exists: vi.fn((p: string) => disk.has(p)),
            list: (folder: string) => ({
                files:
                    folder === ".git"
                        ? [".git/index", ".git/config", ".git/HEAD"]
                        : [],
                folders: [],
            }),
            readBinary: (p: string): ArrayBuffer | Promise<ArrayBuffer> =>
                bytes(disk.get(p)!),
        };
        const manager = {
            plugin: { settings: { basePath: "" } },
            app: { vault: { getName: () => "inspection", adapter } },
            getConfig: () => undefined,
        } as unknown as IsomorphicGit;
        const repo = new Repository(manager);
        const call = vi.fn(() =>
            Promise.resolve({
                code: 0,
                updates: new Map(),
                preimages: new Map(),
                indexEntries: new Map(),
                stagedFiles: new Map(),
                untracked: [],
            })
        );
        vi.spyOn(repo, "startWorker").mockImplementation(() => {
            repo["worker"] = { call, close: vi.fn() } as unknown as Bridge;
            return Promise.resolve(repo["worker"]);
        });
        return { repo, disk, call, bytes, adapter };
    }
    it("does not charge a delayed object read to the next worker after a failed batch", async () => {
        const { repo, adapter } = repository();
        await repo.startWorker();
        const name = ".git/objects/ff/";
        vi.spyOn(adapter, "list").mockReturnValue({
            files: [name + "a".repeat(38), name + "b".repeat(38)],
            folders: [],
        });
        let finished = false;
        vi.spyOn(adapter, "readBinary")
            .mockImplementationOnce(() => {
                throw Error("offline");
            })
            .mockImplementationOnce(async () => {
                await new Promise((resolve) => setTimeout(resolve, 1));
                finished = true;
                return new ArrayBuffer(10);
            });
        await expect(repo["scanObjects"]()).rejects.toThrow("offline");
        expect(finished).toBe(true);
        expect(repo["objectBytes"]).toBe(0);
        repo.dispose();
    });
    it("reuses only identical index data, ordered paths, ignore bytes, configuration and refs", async () => {
        const { repo, disk, call, bytes, adapter } = repository();
        const paths = ["a", "b"];
        const ignore = bytes("foo");
        const inspect = () => repo.inspect(paths, [[".gitignore", ignore]]);
        await inspect();
        await inspect();
        expect(repo.statusHits).toBe(1);
        expect(call).toHaveBeenCalledOnce();
        expect(adapter.exists).not.toHaveBeenCalledWith(".git/index");
        paths.reverse();
        await inspect();
        new Uint8Array(ignore)[0] = 42;
        await inspect();
        disk.set(".git/index", "index2");
        await inspect();
        disk.set(".git/config", "config2");
        await inspect();
        disk.set(".git/refs/heads/main", "b".repeat(40));
        await inspect();
        await repo.inspect(paths, [["dir/.gitignore", ignore]]);
        expect(call).toHaveBeenCalledTimes(7);
        disk.set(".git/refs/heads/main.lock", "locked");
        await expect(inspect()).rejects.toThrow("locked");
        repo.dispose();
    });
    it("stops before reading a pack when unloaded during stat", async () => {
        const { repo, adapter } = repository();
        await repo.startWorker();
        vi.spyOn(adapter, "list").mockReturnValue({
            files: [".git/objects/pack/pack-" + "f".repeat(40) + ".pack"],
            folders: [],
        });
        adapter.stat.mockImplementationOnce(() => {
            repo.dispose();
            return { size: 1 };
        });
        const read = vi.spyOn(adapter, "readBinary");
        await expect(repo["scanObjects"]()).rejects.toThrow("unloaded");
        expect(read).not.toHaveBeenCalled();
    });
    it("reads large loose objects separately", async () => {
        const { repo, adapter, call } = repository();
        await repo.startWorker();
        vi.spyOn(adapter, "list").mockReturnValue({
            files: ["a", "b", "c"].map(
                (c) => ".git/objects/ff/" + c.repeat(38)
            ),
            folders: [],
        });
        adapter.stat.mockReturnValue({ size: 4 * 1024 * 1024 });
        await repo["scanObjects"]();
        expect(call).toHaveBeenCalledTimes(3);
        repo.dispose();
    });
    it("checks pack sizes before allocation and transfers one pack at a time", async () => {
        const { repo, adapter } = repository();
        const pack = ".git/objects/pack/pack-" + "f".repeat(40);
        vi.spyOn(adapter, "list").mockReturnValue({
            files: [pack + ".idx", pack + ".pack"],
            folders: [],
        });
        adapter.stat
            .mockReturnValueOnce({ size: 8 })
            .mockReturnValueOnce({ size: 96 * 1024 * 1024 });
        const read = vi
            .spyOn(adapter, "readBinary")
            .mockReturnValue(new ArrayBuffer(8));
        const call = vi.fn();
        repo["worker"] = { call, close: vi.fn() } as unknown as Bridge;
        await expect(repo["scanObjects"]()).rejects.toThrow("96 MiB");
        expect(read).toHaveBeenCalledOnce();
        expect(call).toHaveBeenCalledOnce();
        repo.dispose();
    });
    it("only transfers owned stage inputs, excluding deletions and duplicate buffers", async () => {
        const { repo, call, bytes } = repository();
        const empty = bytes(""),
            blob = bytes("content");
        await repo.execute("stage", {
            files: [
                ["a", blob],
                ["b", null],
                ["c", blob],
                ["zero", empty],
            ],
        });
        expect(call).toHaveBeenCalledWith(
            expect.objectContaining({ op: "stage" }),
            [blob, empty],
            undefined
        );
        repo.dispose();
    });
    it("invalidates inspection after staging or a worker restart", async () => {
        const { repo, call } = repository();
        await repo.inspect([], []);
        await repo.execute("stage", { files: [] });
        await repo.inspect([], []);
        repo.close();
        await repo.inspect([], []);
        expect(call).toHaveBeenCalledTimes(4);
        expect(repo.statusHits).toBe(0);
        repo.dispose();
    });
});
