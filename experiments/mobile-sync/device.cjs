// The same production manager factory and public methods as the shipping plugin.
// Only the transport and host (fixture config, notices and credentials) differ.
module.exports = class DeviceLab extends module.exports {
    onload() {
        super.onload();
        this.addCommand({
            id: "reopen",
            name: "Check reopen",
            callback: () => this.reopen(),
        });
    }
    async reopen() {
        if (this.running) return;
        this.running = true;
        this.modal?.close();
        const notice = new obs.Notice(
            "Git Lab · Checking the saved repository",
            0
        );
        const v = this.app.vault;
        let m;
        try {
            await this.safe();
            const file = v.getFileByPath(reportPath);
            check(file, "missing-report");
            const saved = await v.adapter.read(reportPath);
            if (
                !saved.startsWith(title + "**PASS**") ||
                saved.includes("## Reopen check")
            ) {
                await this.openReport();
                return;
            }
            const result = { state: "INCOMPLETE" };
            try {
                const start = tick();
                m = await this.openManager("WASM");
                const status = await m.status();
                result.firstStatusMs = ms(start);
                result.cacheHits = m.metrics.hits;
                result.reads = m.metrics.reads;
                const t = tick();
                const verified = await m.audit();
                result.auditMs = ms(t);
                check(
                    !status.all.length && !verified.all.length,
                    "dirty-reopen"
                );
                const commit = await inspect(m, await getHead(m));
                check(
                    commit.tree === fixture.big.trees.edit3,
                    "wrong-reopen-tree"
                );
                result.state = "PASS";
            } catch (e) {
                this.debug?.(e);
                result.code = classify(e);
            }
            check(
                (await v.adapter.read(reportPath)) === saved,
                "changed-report"
            );
            const extra =
                "\n## Reopen check\n\n" +
                result.state +
                "\n\n~~~json\n" +
                JSON.stringify(result, null, 2) +
                "\n~~~\n";
            await v.modify(file, saved + extra);
            await this.openReport();
        } catch (e) {
            this.debug?.(e);
            new obs.Notice(
                "Check reopen stopped. Send the saved report.",
                9000
            );
        } finally {
            m?.unload();
            notice.hide();
            this.running = false;
        }
    }
    async openManager(root) {
        const host = manager(this.app, root).plugin;
        host.localStorage.getWasmEnabled = () => root !== "JS";
        host.localStorage.getWasmRebase = () => !!this.rebase;
        host.localStorage.getUsername = () => null;
        host.gitServerPassword = { get: () => null };
        host.displayError = (error) => {
            this.debug?.(error);
            this.verificationError = true;
        };
        const m = (host.gitManager = await mobileManager(host));
        check(m instanceof WasmGit === (root !== "JS"), "backend-selection");
        // The network shim rejects all other URLs. No real credentials are used.
        m.getRemoteUrl = async () =>
            "https://github.com/offline-fixture/lab.git";
        return m;
    }
    async setup(root, meta) {
        const dst = (this.info.setup[root] = {});
        await this.provision(root, meta, dst);
        await this.save(root + " initial status");
        const packs = Object.fromEntries(
            Object.entries(meta.packs).map(([k, v]) => [k, unpack(v)])
        );
        const peer = (labServer572 = new Peer(packs, meta.base));
        this.observePeer?.(root, peer);
        // Change two notes before the manager subscribes to file events.
        // The command immediately following the preview must see both.
        const first = meta.first.replace("Shared", "Mobile");
        if (root === "WASM") {
            this.phase = "prepare-cold-edits";
            await this.edit(root, one, meta.first, first);
            await this.edit(root, two, "Base\n", "BASE\n");
            const note = this.app.vault.getFileByPath("WASM/" + one);
            await this.app.workspace.getLeaf(false).openFile(note);
            check(this.app.workspace.getActiveFile() === note, "active-note");
        }
        this.phase = "cold-status";
        let t = tick(),
            m = await this.openManager(root);
        this.mirror = { close: () => m.unload() };
        if (root === "WASM") {
            const preview = await m.status({ allowPending: true });
            dst.previewMs = ms(t);
            dst.previewReads = m.metrics.reads;
            dst.pending = m.metrics.remaining;
            dst.secondEditDeferred = !preview.changed.some(
                (f) => f.path === two
            );
            check(
                preview.verifying &&
                    dst.pending > 0 &&
                    dst.secondEditDeferred &&
                    preview.changed.some((f) => f.path === one),
                "cold-preview"
            );
            this.phase = "complete-cold-status";
            const now = tick();
            const verified = await m.status();
            dst.commandWaitMs = ms(now);
            dst.initialStatusMs = ms(t);
            check(
                !verified.verifying &&
                    !m.metrics.remaining &&
                    verified.all.length === 2 &&
                    [one, two].every((path) =>
                        verified.changed.some((f) => f.path === path)
                    ),
                "missed-cold-edit"
            );
            dst.coldEdits = "PASS";
            dst.scan = m.metrics;
            await this.openReport();
            await this.edit(root, one, first, meta.first);
            await this.edit(root, two, "BASE\n", "Base\n");
            check(!(await m.status()).all.length, "cold-restore");
        } else {
            check(!(await m.status()).all.length, "dirty-start");
            dst.initialStatusMs = ms(t);
        }
        if (root !== "JS") {
            dst.cold = m.metrics;
            m.unload();
            this.phase = "reopen";
            t = tick();
            m = await this.openManager(root);
            check(!(await m.status()).all.length, "dirty-reopen");
            dst.reopenMs = ms(t);
            dst.reopen = m.metrics;
            this.mirror.manager = m;
        }
        check((await getHead(m)) === meta.base, "wrong-local-head");
        return { m, peer };
    }
    async compare(root) {
        const meta = fixture.big;
        const { m, peer } = await this.setup(root, meta);
        const a = this.app.vault.adapter;
        let first = meta.first,
            prev = meta.base;
        for (const name of ["ff", "merge", "edit1", "edit2", "edit3"]) {
            const row = { engine: root, case: name, maxFrameGapMs: 0 };
            const time = async (k, fn) => {
                this.phase = k;
                const t = tick(),
                    value = await fn();
                row[k] = ms(t);
                return value;
            };
            const incoming = name === "ff" || name === "merge",
                changed = name !== "ff";
            if (incoming) peer.change(meta, name);
            else peer.pack = peer.packs.empty;
            await this.save(root + " " + name);
            const n = peer.calls.length,
                pushes = peer.pushed.length,
                hidden = this.info.backgrounds;
            this.tracing = row;
            const start = tick();
            if (changed) {
                const next = first + "Phone " + name + "\n";
                await time("save", () => this.edit(root, one, first, next));
                first = next;
            }
            const s = await time("status", () => m.status());
            check(
                s.all.length === Number(changed) &&
                    (!changed || s.changed[0]?.path === one),
                "status"
            );
            if (changed) {
                const writes = m.metrics?.journalWrites;
                check(
                    (await time("stageCommit", () =>
                        m.commitAll({ status: s, message: name })
                    )) === 1,
                    "commit-count"
                );
                if (root === "WASM") {
                    row.journalWrites = m.metrics.journalWrites - writes;
                    row.journal = m.metrics.lastWrite;
                    check(
                        row.journal &&
                            Object.values(row.journal).every(
                                (n) => Number.isFinite(n) && n >= 0
                            ),
                        "journal-profile"
                    );
                    check(row.journalWrites === 1, "unexpected-journal-count");
                }
            }
            const pulled = await time("pull", () => m.pull());
            check(
                pulled.status === (incoming ? "updated" : "up-to-date"),
                "pull"
            );
            if (changed)
                check(
                    (await time("push", () => m.push())).status === "pushed",
                    "push"
                );
            check(
                !(await time("final", () => m.status())).all.length,
                "dirty-end"
            );
            row.totalMs = ms(start);
            row.background =
                hidden !== this.info.backgrounds || document.hidden;
            row.requests = peer.calls.length - n;
            await wait(35);
            this.tracing = null;
            this.phase = "verify-cycle";
            if (name === "merge") first = first.replace("Shared", "Desktop");
            const head = await getHead(m),
                c = await inspect(m, head);
            check(c.tree === meta.trees[name], "native-tree");
            check(
                peer.head === head &&
                    peer.pushed.length === pushes + Number(changed),
                "receiver-tip"
            );
            check(
                (await a.read(root + "/" + one)) === first &&
                    (await a.read(root + "/" + two)) === "Desktop\n",
                "contents"
            );
            if (name === "merge") {
                check(
                    c.parent.length === 2 && c.parent[1] === meta.merge,
                    "merge-parents"
                );
                const local = await inspect(m, c.parent[0]);
                check(
                    local.parent.length === 1 && local.parent[0] === prev,
                    "local-parent"
                );
            } else
                check(c.parent.length === 1 && c.parent[0] === prev, "parent");
            prev = head;
            row.result = "PASS";
            this.info.cycles.push(row);
            await this.save(root + " " + name + " verified");
        }
        if (root === "WASM") {
            this.finalWasm = prev;
            this.info.warm = m.metrics;
            await this.save("Same-size edit and partial staging");
            await this.probeStale(this.mirror, "foreground");
            this.phase = "partial-staging";
            const a1 = first + "staged\n",
                b = a1 + "unstaged\n";
            await this.edit(root, one, first, a1);
            await m.stage(one, false);
            await this.edit(root, one, a1, b);
            const partial = await m.status();
            check(
                partial.changed[0]?.path === one &&
                    partial.staged[0]?.path === one,
                "partial-state"
            );
            await this.edit(root, one, b, first);
            await m.stage(one, false);
            check(!(await m.status()).all.length, "restore-index");
            this.info.partialStage = "PASS";
            await this.bulk(m);
            await this.recovery(m);
        }
    }
    async bulk(m) {
        await this.save("Repeated status and 64-note staging");
        this.phase = "bulk-staging";
        const hidden = this.info.backgrounds;
        const checks = [];
        const hits = m.metrics.statusHits ?? 0;
        for (let i = 0; i < 7; i++) {
            const start = tick();
            const status = await m.status();
            checks.push(ms(start));
            check(!status.verifying && !status.all.length, "dirty-warm");
        }
        const reused = (m.metrics.statusHits ?? 0) - hits;
        const original = new Map();
        const a = this.app.vault.adapter;
        for (let i = 0; i < 64; i++) {
            const name =
                "Sample/" +
                String(i % 60).padStart(2, "0") +
                "/" +
                String(i).padStart(4, "0") +
                ".md";
            const text = await a.read("WASM/" + name);
            check(text.startsWith("# Sample " + i + "\n"), "unexpected-sample");
            original.set(name, text);
        }
        const times = [],
            writes = [];
        for (const restore of [false, true]) {
            for (const [name, text] of original) {
                const after = text + "Bulk edit\n";
                await this.edit(
                    "WASM",
                    name,
                    restore ? after : text,
                    restore ? text : after
                );
            }
            const status = await m.status();
            check(
                !status.verifying &&
                    status.changed.length === 64 &&
                    status.changed.every((x) => original.has(x.path)),
                "bulk-selection"
            );
            const before = m.metrics.journalWrites,
                start = tick();
            await m.stageAll({ status });
            times.push(ms(start));
            writes.push(m.metrics.lastWrite);
            check(m.metrics.journalWrites === before + 1, "bulk-journal");
            const staged = await m.status();
            check(
                !staged.changed.length &&
                    staged.staged.length === (restore ? 0 : 64) &&
                    staged.staged.every((x) => original.has(x.path)),
                "bulk-index"
            );
        }
        check((await getHead(m)) === this.finalWasm, "bulk-head");
        this.info.bulk = {
            result: "PASS",
            notes: original.size,
            checks,
            reused,
            stageMs: times[0],
            restoreMs: times[1],
            stageJournal: writes[0],
            restoreJournal: writes[1],
            background: hidden !== this.info.backgrounds || document.hidden,
        };
    }
    async measurePreview(m, start) {
        const preview = await m.status({ allowPending: true });
        return {
            start,
            preview,
            firstStatusMs: ms(start),
            pending: m.metrics.remaining,
        };
    }
    async probeStale(mirror, kind) {
        this.phase = "disk-audit";
        const a = this.app.vault.adapter,
            m = mirror.manager;
        const path = "WASM/" + two;
        check((await a.read(path)) === "Desktop\n", "wrong-probe-input");
        if (kind === "afterReturn") {
            const reading = await (this.onReturn ??
                this.measurePreview(m, tick()));
            if (reading.error) throw reading.error;
            const { start, preview, firstStatusMs, pending } = reading;
            check(!preview.all.length, "resume-status");
            const observed = this.info.resumeState === "RETURNED";
            const edit = tick(),
                before = m.metrics.overlaps;
            // The lab host requests a new view only when the production
            // manager asks for a refresh, as Source Control would.
            let update;
            const listener = this.app.workspace.on(
                "obsidian-git:refresh",
                () => {
                    update ??= m
                        .status({ allowPending: true })
                        .catch((error) => ({ error }));
                }
            );
            try {
                await this.edit("WASM", two, "Desktop\n", "DESKTOP\n");
                while (observed && !update && ms(edit) < 3000) await wait(10);
            } finally {
                this.app.workspace.offref(listener);
            }
            if (observed)
                check(
                    preview.verifying && pending > 0 && update,
                    "no-resume-refresh"
                );
            const next = await (update ?? m.status({ allowPending: true }));
            if (next.error) throw next.error;
            if (observed) check(next.verifying, "late-resume-refresh");
            const editStatusMs = ms(edit);
            check(next.changed[0]?.path === two, "missed-resume-edit");
            await this.edit("WASM", two, "DESKTOP\n", "Desktop\n");
            while (m.metrics.remaining) {
                this.active();
                check(
                    !this.verificationError && ms(start) < 180000,
                    "verification-timeout"
                );
                await wait(50);
            }
            check(
                !this.verificationError && !(await m.status()).all.length,
                "resume-dirty"
            );
            const overlaps = m.metrics.overlaps - before;
            if (observed) check(overlaps > 0, "missing-background-overlap");
            this.info[kind] = {
                result: "PASS",
                eventRefresh: !!update,
                overlaps,
                firstStatusMs,
                pending,
                preview: !!preview.verifying,
                editStatusMs,
                duringVerification: !!next.verifying,
                completeMs: ms(start),
            };
            return;
        }
        const t = tick();
        await a.write(path, "DESKTOP\n");
        check(
            (await m.audit()).changed[0]?.path === two,
            "missed-same-size-edit"
        );
        const auditAndEditMs = ms(t);
        await a.write(path, "Desktop\n");
        check(!(await m.status()).all.length, "failed-to-restore");
        this.info[kind] = { result: "PASS", auditAndEditMs };
    }
    async recovery(m) {
        await this.save("Interrupted write and recovery");
        this.phase = "interrupt-write";
        const a = this.app.vault.adapter,
            path = "WASM/Notes/Recovery.md";
        check(!(await a.exists(path)), "sample-not-fresh");
        await a.write(path, "original\n");
        const other = "WASM/Notes/Before.md";
        check(!(await a.exists(other)), "unexpected-file");
        const journal = new Journal(this.app, "WASM/");
        const original = a.writeBinary;
        let hit = false;
        try {
            a.writeBinary = async function (p, bytes, ...rest) {
                if (p === path) {
                    hit = true;
                    throw Error("simulated interruption");
                }
                return original.call(this, p, bytes, ...rest);
            };
            await journal.commit({
                guards: [],
                changes: [
                    {
                        path: "Notes/Before.md",
                        before: null,
                        after: encode("first\n").buffer,
                    },
                    {
                        path: "Notes/Recovery.md",
                        before: encode("original\n").buffer,
                        after: encode("restored\n").buffer,
                    },
                ],
            });
        } catch (e) {
            if (!hit) throw e;
        } finally {
            a.writeBinary = original;
        }
        check(hit && journal.pending, "missing-journal");
        check((await a.read(other)) === "first\n", "partial-journal");
        await a.write(path, "edited after interruption\n");
        let blocked = false;
        try {
            await journal.recover();
        } catch (e) {
            if (!String(e).includes("Concurrent change")) throw e;
            blocked = true;
        }
        check(
            blocked &&
                journal.pending &&
                (await a.read(path)) === "edited after interruption\n",
            "recovery-clobbered-edit"
        );
        this.info.concurrentRecovery = "PASS";
        await a.write(path, "original\n");
        this.phase = "recover-write";
        const fresh = await this.openManager("WASM");
        fresh.unload();
        check(
            !journal.pending && (await a.read(path)) === "restored\n",
            "recovery"
        );
        await a.remove(path);
        await a.remove(other);
        check(!(await m.status()).all.length, "recovery-dirty");
        this.info.recovery = "PASS";
        this.phase = "rename-and-restore";
        const originalPath = "WASM/" + two;
        const moved = "WASM/Notes/Moved.md";
        check(!(await a.exists(moved)), "sample-not-fresh");
        await a.rename(originalPath, moved);
        const dirty = await m.status();
        check(
            dirty.changed.some((f) => f.path === two && f.workingDir === "D") &&
                dirty.changed.some(
                    (f) => f.path === "Notes/Moved.md" && f.workingDir === "U"
                ),
            "rename-status"
        );
        await m.stageAll({ status: dirty });
        const staged = await m.status();
        check(
            staged.staged.length === 2 && !staged.changed.length,
            "rename-staged"
        );
        await a.rename(moved, originalPath);
        await m.stageAll({});
        check(!(await m.status()).all.length, "rename-restore");
        this.info.rename = "PASS";
    }
    async replay() {
        const meta = fixture.small,
            { m, peer } = await this.setup("Replay", meta);
        this.phase = "incoming-collision";
        const file = "Replay/" + one;
        const adapter = this.app.vault.adapter;
        const newer = meta.first.replace("Shared", "Mobile");
        await adapter.write(file, newer);
        peer.change(meta, "clean");
        let collision = false;
        try {
            await m.pull();
        } catch (e) {
            if (!String(e).includes("Concurrent change")) throw e;
            collision = true;
        }
        check(
            collision &&
                (await adapter.read(file)) === newer &&
                (await getHead(m)) === meta.base,
            "incoming-clobbered-edit"
        );
        this.info.incomingCollision = "PASS";
        await adapter.write(file, meta.first);
        let text = meta.first;
        for (const msg of ["Phone one", "Phone two"]) {
            this.phase = "create-commits";
            const next = text + msg + "\n";
            await this.edit("Replay", one, text, next);
            text = next;
            check((await m.status()).changed[0]?.path === one, "replay-edit");
            await m.commitAll({ message: msg });
        }
        const before = await getHead(m);
        const a = this.app.vault.adapter;
        peer.change(meta, "conflict");
        for (const rebase of [false, true]) {
            this.rebase = rebase;
            this.phase = rebase ? "rebase-conflict" : "merge-conflict";
            let conflict = false;
            try {
                await m.pull();
            } catch (e) {
                if (!String(e).includes("Integration conflict")) throw e;
                conflict = true;
            }
            check(
                conflict &&
                    (await getHead(m)) === before &&
                    (await a.read("Replay/" + one)) === text &&
                    !(await m.status()).all.length,
                "conflict-mutation"
            );
            this.info[rebase ? "rebaseConflict" : "mergeConflict"] = "PASS";
        }
        await this.save("Two-commit rebase");
        this.phase = "replay";
        peer.change(meta, "clean");
        const t = tick();
        check((await m.pull()).status === "updated", "rebase");
        this.info.rebasePullMs = ms(t);
        this.rebase = false;
        const head = await getHead(m),
            c = await inspect(m, head),
            prev = await inspect(m, c.parent[0]);
        check(
            c.tree === meta.trees.replay &&
                c.parent.length === 1 &&
                prev.parent.length === 1 &&
                prev.parent[0] === meta.clean,
            "rebase-parents"
        );
        check(
            c.message.trim() === "Phone two" &&
                prev.message.trim() === "Phone one",
            "rebase-order"
        );
        check(
            (
                await a.read("Replay/.git/refs/obsidian-backup/" + before)
            ).trim() === before,
            "backup"
        );
        check(
            (await a.read("Replay/" + one)) ===
                text.replace("Shared", "Desktop") &&
                !(await m.status()).all.length,
            "rebase-content"
        );
        this.info.rebase = "PASS";
        this.phase = "rejected-push";
        peer.reject = true;
        const n = peer.calls.length;
        let rejected = false;
        try {
            await m.push();
        } catch (e) {
            if (!String(e).includes("Push rejected")) throw e;
            rejected = true;
        }
        check(
            rejected &&
                peer.calls.slice(n).some(([x]) => x === 4) &&
                !peer.pushed.length &&
                peer.head === meta.clean &&
                (await getHead(m)) === head,
            "rejected"
        );
        this.info.rejectedPush = "PASS";
        this.phase = "retry-push";
        peer.reject = false;
        await m.push();
        check(peer.head === head && peer.pushed.length === 1, "retry");
        this.info.retry = "PASS";
    }
};
