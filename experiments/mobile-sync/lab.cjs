"use strict";
const obs = require("obsidian");
const tick = () => performance.now(),
    ms = (t) => Math.round((tick() - t) * 10) / 10;
const wait = (t) => new Promise((r) => setTimeout(r, t));
const one = "Notes/One.md",
    two = "Notes/Two.md";
const reportPath = "Git Lab report.md",
    title = "# Git Lab report\n\n";
const encode = (s) => new TextEncoder().encode(s),
    decode = (a) => new TextDecoder().decode(a);
const hex = (a) =>
    Array.from(new Uint8Array(a), (x) => x.toString(16).padStart(2, "0")).join(
        ""
    );
function check(ok, code = "unexpected-result") {
    if (!ok) {
        const err = Error(code);
        err.labCode = code;
        throw err;
    }
}
// Only report fixed labels. Android exception strings can contain sensitive
// filesystem locations and must never be copied into a user's report.
function classify(err) {
    const text =
        String(err?.code || "") +
        " " +
        String(err?.name || "") +
        " " +
        String(err?.message || err);
    if (/Git worker stopped|Git worker closed/i.test(text))
        return "worker-start";
    if (/ENOENT|not.?found|no such file|does not exist|not exist/i.test(text))
        return "missing";
    if (/EACCES|EPERM|permission|not.?allowed|denied|securityerror/i.test(text))
        return "denied";
    if (/ENOSPC|quota|disk full|no space/i.test(text)) return "no-space";
    if (/EEXIST|already exists/i.test(text)) return "already-exists";
    if (/invalidcharacter|decod|base64/i.test(text)) return "decode";
    if (/out of memory|allocation failed/i.test(text)) return "memory";
    if (/timed? ?out/i.test(text)) return "timeout";
    if (/unavailable|unsupported|not supported/i.test(text))
        return "unsupported";
    if (err?.name === "TypeError") return "type-error";
    if (err?.name === "RangeError") return "range-error";
    return "failed";
}
function unpack(encoded) {
    check(
        typeof encoded === "string" && encoded.length % 4 === 0,
        "invalid-payload"
    );
    const bytes = new Uint8Array(Math.floor(encoded.length / 4) * 3);
    let used = 0;
    for (let i = 0; i < encoded.length; i += 65536) {
        const block = atob(encoded.slice(i, i + 65536));
        for (let j = 0; j < block.length; j++)
            bytes[used++] = block.charCodeAt(j);
    }
    return bytes.slice(0, used).buffer;
}
function role(name) {
    if (name.endsWith(".pack")) return "base-pack";
    if (name.endsWith(".idx")) return "pack-index";
    if (name.endsWith("/index")) return "git-index";
    if (name.endsWith("/config")) return "config";
    if (name.endsWith("/HEAD")) return "head";
    if (name.endsWith("/main"))
        return name.includes("remotes") ? "tracking-ref" : "branch-ref";
    if (name.endsWith(".gitignore")) return "ignore";
    if (name.endsWith(".bin")) return "attachment";
    if (name.endsWith(".md")) return "note";
    return "git-data";
}
async function ensureDir(adapter, folder) {
    let path = "";
    for (const part of folder.split("/")) {
        path = path ? path + "/" + part : part;
        if (!(await adapter.exists(path))) await adapter.mkdir(path);
    }
}
function join(...args) {
    const chunks = args.map((a) =>
        typeof a === "string" ? encode(a) : new Uint8Array(a)
    );
    const result = new Uint8Array(chunks.reduce((sum, c) => sum + c.length, 0));
    let i = 0;
    for (const x of chunks) {
        result.set(x, i);
        i += x.length;
    }
    return result;
}
const packet = (body) => {
    const b = join(body);
    return join((b.length + 4).toString(16).padStart(4, "0"), b);
};
const isOid = (s) => /^[a-f0-9]{40}$/.test(s);
class Peer {
    constructor(packs, base) {
        this.packs = packs;
        this.head = base;
        this.calls = [];
        this.pushed = [];
    }
    change(meta, label) {
        this.head = meta[label];
        this.pack = this.packs[label];
    }
    async request(action, body = new ArrayBuffer(0)) {
        check(isOid(this.head), "bad-peer");
        const b = new Uint8Array(body);
        this.calls.push([action, b.length]);
        if (action === 1 || action === 3) {
            const read = action === 1;
            const ad = packet(
                "# service=git-" + (read ? "upload" : "receive") + "-pack\n"
            );
            const refs = read
                ? join(
                      packet(
                          this.head +
                              " HEAD\0side-band-64k ofs-delta symref=HEAD:refs/heads/main\n"
                      ),
                      packet(this.head + " refs/heads/main\n")
                  )
                : packet(
                      this.head +
                          " refs/heads/main\0report-status side-band-64k ofs-delta\n"
                  );
            return join(ad, "0000", refs, "0000").buffer;
        }
        if (action === 2) {
            const text = decode(b);
            if (!text.includes("want ")) return packet("NAK\n").buffer;
            check(
                text.includes("want " + this.head) && this.pack,
                "unexpected-fetch"
            );
            if (!text.includes("done")) return packet("NAK\n").buffer;
            const data = new Uint8Array(this.pack);
            const parts = [packet("NAK\n")];
            if (text.includes("side-band")) {
                for (let i = 0; i < data.length; i += 16000)
                    parts.push(packet(join("\x01", data.slice(i, i + 16000))));
                parts.push("0000");
            } else parts.push(data);
            return join(...parts).buffer;
        }
        check(action === 4, "bad-service");
        const length = parseInt(decode(b.slice(0, 4)), 16);
        const command = decode(b.slice(4, length));
        const match = /^([0-9a-f]{40}) ([0-9a-f]{40}) refs\/heads\/main\0/.exec(
            command
        );
        check(
            match &&
                match[1] === this.head &&
                match[2] !== match[1] &&
                command.includes("report-status"),
            "push-refs"
        );
        check(decode(b.slice(length, length + 4)) === "0000", "push-flush");
        const pack = b.slice(length + 4);
        check(
            decode(pack.slice(0, 4)) === "PACK" &&
                pack.length > 32 &&
                new DataView(pack.buffer).getUint32(8) > 0,
            "push-pack"
        );
        if (globalThis.crypto?.subtle) {
            check(
                hex(await crypto.subtle.digest("SHA-1", pack.slice(0, -20))) ===
                    hex(pack.slice(-20)),
                "pack-checksum"
            );
        }
        const reject = this.reject;
        if (!reject) {
            this.head = match[2];
            this.pushed.push(pack);
        }
        const reply = join(
            packet("unpack ok\n"),
            packet(
                reject
                    ? "ng refs/heads/main simulated rejection\n"
                    : "ok refs/heads/main\n"
            ),
            "0000"
        );
        return command.includes("side-band")
            ? join(packet(join("\x01", reply)), "0000").buffer
            : reply.buffer;
    }
}
function manager(app, root) {
    const host = {
        app,
        settings: {
            ...defaults,
            basePath: root,
            disablePopups: true,
            mergeStrategy: "none",
        },
        log() {},
        warn() {},
        setPluginState() {},
        localStorage: { getHostname: () => "" },
    };
    const m = (host.gitManager = new Manager(host));
    const original = m.getRepo.bind(m);
    m.getRepo = () => ({
        ...original(),
        onAuth: () => ({ cancel: true }),
        onAuthFailure: () => ({ cancel: true }),
    });
    return m;
}
async function inspect(m, oid) {
    return (await m.wrapFS(git.readCommit({ ...m.getRepo(), oid }))).commit;
}
async function getHead(m) {
    return m.wrapFS(git.resolveRef({ ...m.getRepo(), ref: "HEAD" }));
}
class Mirror {
    constructor(lab, root, peer, metrics) {
        this.lab = lab;
        this.root = root;
        this.peer = peer;
        this.metrics = metrics;
        this.a = lab.app.vault.adapter;
        this.folders = new Set();
    }
    async start() {
        const t = tick(),
            m = this.metrics;
        check(
            typeof Worker === "function" && typeof WebAssembly === "object",
            "worker-or-wasm-unavailable"
        );
        this.lab.phase = "decode-worker";
        const code = unpack(fixture.worker);
        this.lab.phase = "create-worker";
        this.url = URL.createObjectURL(
            new Blob([code], { type: "text/javascript" })
        );
        const w = (this.worker = new Worker(this.url));
        w.onerror = (e) => {
            e.preventDefault();
            this.reject?.(
                Object.assign(Error("worker-start"), {
                    labCode: "worker-start",
                })
            );
        };
        w.onmessage = async ({ data: d }) => {
            if (d.action) {
                try {
                    const bytes = await this.peer.request(d.action, d.body);
                    w.postMessage({ reply: true, bytes }, [bytes]);
                } catch (e) {
                    this.lab.debug?.(e);
                    w.postMessage({ reply: true, error: "fixture" });
                }
            } else if (d.error) {
                this.reject(Error(d.error));
            } else this.resolve(d);
        };
        this.lab.phase = "initialize-worker";
        await this.call("init");
        m.initMs = ms(t);
        this.lab.phase = "list-working-tree";
        // The archive no longer contains hidden Git entries. Import exactly the
        // material we provisioned, even if a mobile listing filters dotfiles.
        const paths = Object.keys(
            this.root === "Replay" ? fixture.small.seed : fixture.big.seed
        );
        const walk = async (p) => {
            const list = await this.a.list(p);
            for (const path of list.files) {
                check(
                    path.startsWith(this.root + "/") && !path.includes(".."),
                    "unexpected-input"
                );
                const rel = path.slice(this.root.length + 1);
                if (
                    /^(?:Notes\/(?:One|Two)\.md|Sample\/\d{2}\/\d{4}\.md|Media\/blob\.bin)$/.test(
                        rel
                    )
                )
                    paths.push(rel);
            }
            for (const f of list.folders) {
                const rel = f.slice(this.root.length + 1);
                if (!/^(?:Notes|Sample(?:\/\d{2})?|Media)$/.test(rel)) continue;
                this.folders.add(rel);
                await walk(f);
            }
        };
        await walk(this.root);
        check(
            paths.filter((p) => p.endsWith(".md")).length ===
                (this.root === "WASM" ? 3000 : 2),
            "mirror-files"
        );
        m.files = paths.length;
        check(
            this.root === "Replay" || paths.includes("Media/blob.bin"),
            "mirror-attachment"
        );
        this.lab.phase = "copy-working-tree";
        m.inputBytes = 0;
        for (let i = 0; i < paths.length; i += 16) {
            this.lab.active();
            const batch = await Promise.all(
                paths.slice(i, i + 16).map((p) => this.read(p))
            );
            m.inputBytes += batch.reduce((s, x) => s + x[1].byteLength, 0);
            await this.call("copy", "", batch);
            if (i && i % 512 === 0)
                await this.lab.save(this.root + " copied " + i + " files");
        }
        const prime = tick();
        this.lab.phase = "prime-worker-index";
        await this.call(0);
        m.primeMs = ms(prime);
        m.setupMs = ms(t);
        this.lab.phase = "initial-worker-status";
        check((await this.call(1, one)) === 0, "dirty-mirror");
    }
    async read(name) {
        try {
            const b = await this.a.readBinary(this.root + "/" + name);
            return [name, b.slice(0)];
        } catch (e) {
            check(false, "copy-" + role(name) + "-" + classify(e));
        }
    }
    async sync(name) {
        await this.call("copy", "", [await this.read(name)]);
    }
    async apply(updates) {
        const priority = (p) =>
            p.startsWith(".git/objects/")
                ? 0
                : p.startsWith("Notes/")
                  ? 1
                  : p.startsWith(".git/refs/")
                    ? 3
                    : 2;
        updates.sort((a, b) => priority(a[0]) - priority(b[0]));
        for (const [p, bytes] of updates) {
            this.lab.active();
            check(
                !p.includes("..") &&
                    /^(?:\.git\/(?:objects\/[a-f0-9]{2}\/[a-f0-9]{38}|objects\/pack\/pack-[0-9a-f]{40}\.(?:idx|pack)|(?:logs\/)?refs\/(?:heads\/main|remotes\/origin\/main)|logs\/HEAD|HEAD|index|FETCH_HEAD|ORIG_HEAD|COMMIT_EDITMSG)|Notes\/(?:One|Two)\.md)$/.test(
                        p
                    ),
                "unexpected-output"
            );
            const file = this.root + "/" + p;
            if (p.startsWith("Notes/")) {
                const v = this.lab.app.vault,
                    note = v.getFileByPath(file);
                check(note, "missing-output");
                await v.modifyBinary(note, bytes);
            } else {
                const folder = p.slice(0, p.lastIndexOf("/"));
                if (!this.folders.has(folder)) {
                    await ensureDir(this.a, this.root + "/" + folder);
                    this.folders.add(folder);
                }
                await this.a.writeBinary(file, bytes);
            }
        }
    }
    async call(op, arg = "", files = []) {
        this.lab.active();
        let timeout;
        try {
            const data = await new Promise((ok, no) => {
                this.resolve = ok;
                this.reject = no;
                timeout = setTimeout(
                    () =>
                        no(
                            Object.assign(Error("worker-timeout"), {
                                labCode: "worker-timeout",
                            })
                        ),
                    90000
                );
                this.worker.postMessage(
                    { op, arg, files },
                    files.map((x) => x[1])
                );
            });
            this.metrics.wasmCapacityBytes = Math.max(
                data.capacity,
                this.metrics.wasmCapacityBytes || 0
            );
            if (data.updates.length) await this.apply(data.updates);
            return data.code;
        } finally {
            clearTimeout(timeout);
            this.reject = this.resolve = null;
        }
    }
    close() {
        this.worker?.terminate();
        this.worker = null;
        this.reject?.(Error("stopped"));
        if (this.url) URL.revokeObjectURL(this.url);
        this.url = null;
    }
}

module.exports = class GitLab extends obs.Plugin {
    onload() {
        this.stopped = false;
        this.addCommand({
            id: "run",
            name: "Run checks",
            callback: () => this.run(),
        });
        this.addCommand({
            id: "resume",
            name: "Check resume",
            callback: () => this.resume(),
        });
        this.addCommand({
            id: "report",
            name: "Open report",
            callback: () => this.openReport(),
        });
        this.app.workspace.onLayoutReady(async () => {
            try {
                await this.safe();
                const existing =
                    await this.app.vault.adapter.exists(reportPath);
                if (!this.stopped && !this.running && !this.owns)
                    this.screen(existing ? "saved" : "start");
            } catch {
                new obs.Notice(
                    "Git Lab needs its own complete test vault.",
                    8000
                );
            }
        });
        this.registerDomEvent(document, "visibilitychange", () => {
            if (!this.running) return;
            if (document.hidden) {
                this.hiddenAt = Date.now();
                this.info.backgrounds++;
            } else if (this.hiddenAt) {
                this.info.hiddenMs += Math.max(0, Date.now() - this.hiddenAt);
                this.hiddenAt = 0;
                this.lastFrame = tick();
                if (
                    fixture.device &&
                    this.info.resumeState === "WAITING" &&
                    !this.onReturn
                ) {
                    const start = tick();
                    // Run after the manager gets the same visibility event. Capture
                    // the preview before the 250 ms polling loop or report writes.
                    this.onReturn = wait(0)
                        .then(() =>
                            this.measurePreview(this.mirror.manager, start)
                        )
                        .catch((error) => ({ error }));
                }
            }
        });
    }
    onunload() {
        this.stopped = true;
        clearTimeout(this.expire);
        this.modal?.close();
        this.end();
    }
    async openReport() {
        const file = this.app.vault.getFileByPath(reportPath);
        if (file) await this.app.workspace.getLeaf(false).openFile(file);
        else new obs.Notice("Run the checks first to create Git Lab report.");
    }
    screen(stage) {
        if (this.stopped) return;
        this.modal?.close();
        const modal = (this.modal = new obs.Modal(this.app));
        modal.setTitle(fixture.device ? "Git Lab 2.3" : "Git Lab 1.1");
        const body = modal.contentEl;
        const button = (label, action, id, primary = false) => {
            const b = body.createEl("button", {
                text: label,
                cls: primary ? "mod-cta" : "",
            });
            b.dataset.lab = id;
            b.style.margin = "4px 8px 4px 0";
            b.addEventListener("click", () => {
                modal.close();
                void action();
            });
        };
        if (stage === "start") {
            body.createEl("p", {
                text: "Compare the Obsidian Git mobile backend with libgit2 WASM in two copies of a 3,000-note test repository.",
            });
            body.createEl("p", {
                text: "This changes sample files on this device. No account or network is needed. The report stays in this vault.",
            });
            body.createEl("p", {
                text: "Wait for indexing to finish, then keep Obsidian open during the checks. Allow several minutes.",
            });
            button("Run checks", () => this.run(), "run", true);
            button("Later", () => {}, "later");
            body.createEl("small", {
                text: "You can also use Git Lab in the command palette.",
            }).style.display = "block";
        } else {
            if (stage === "saved") {
                body.createEl("p", {
                    text: "A report is already saved here. Send the note even if the run stopped early. To repeat, extract a fresh copy.",
                });
                if (fixture.device)
                    button("Check reopen", () => this.reopen(), "reopen", true);
            } else if (stage === "done" && this.info.state === "PASS") {
                body.createEl("p", {
                    text: "The automated checks passed. For the optional resume check, switch apps when prompted, wait about 10 seconds, then return.",
                });
                button("Check resume", () => this.resume(), "resume", true);
            } else if (stage === "resume") {
                body.createEl("p", {
                    text:
                        "Resume check · " +
                        this.info.resumeState +
                        ". The report has been updated.",
                });
                if (fixture.device)
                    body.createEl("p", {
                        text: "For a final cache test, close Obsidian completely and open this vault again. Tap Check reopen before sending the report.",
                    });
            } else
                body.createEl("p", {
                    text: "Some checks stopped early. The report includes the last step and any completed checks.",
                });
            body.createEl("p", {
                text: "Send Git Lab report.md or copy the entire note. Include the phone model and any freezes you noticed.",
            });
            button(
                "Open report",
                () => this.openReport(),
                "report",
                stage !== "done" || this.info?.state !== "PASS"
            );
        }
        modal.open();
    }
    active() {
        check(!this.stopped, "stopped");
    }
    end() {
        this.running = false;
        this.mirror?.close();
        this.mirror = null;
        this.notice?.hide();
        this.notice = null;
        cancelAnimationFrame(this.frame);
        labServer572 = null;
    }
    async safe() {
        const a = this.app.vault.adapter;
        const mark = JSON.parse(await a.read(".obsidian/lab-marker.json"));
        check(
            mark.format === "sync-check-572-v11" &&
                mark.base === fixture.big.base,
            "marker"
        );
        check(!(await a.exists(".git")), "unexpected-vault");
    }
    async provision(root, meta, dst) {
        const start = tick(),
            v = this.app.vault,
            a = v.adapter;
        this.phase = "check-sample";
        check(["JS", "WASM", "Replay"].includes(root), "unexpected-sample");
        const base = root + "/";
        const count = (dst.notes = v
            .getMarkdownFiles()
            .filter((f) => f.path.startsWith(base)).length);
        check(
            count === (root === "Replay" ? 2 : 3000),
            "indexing-or-extraction"
        );
        this.phase = "read-first-note";
        check((await a.read(base + one)) === meta.first, "first-note-changed");
        this.phase = "read-second-note";
        check((await a.read(base + two)) === "Base\n", "second-note-changed");
        this.phase = "check-empty-repository";
        for (const name of [".git", ".gitignore", "Media"]) {
            check(!(await a.exists(base + name)), "fresh-copy-required");
        }
        this.phase = "create-git-directory";
        await a.mkdir(base + ".git");
        dst.verifiedFiles = 0;
        for (const [name, encoded] of Object.entries(meta.seed)) {
            this.active();
            check(
                /^(?:\.gitignore|\.git\/(?:HEAD|config|index|refs\/heads\/main|refs\/remotes\/origin\/main|objects\/pack\/pack-[0-9a-f]{40}\.(?:idx|pack)))$/.test(
                    name
                ),
                "invalid-seed-path"
            );
            const label = role(name),
                path = base + name;
            this.phase = "decode-" + label;
            const bytes = unpack(encoded);
            this.phase = "create-parent-" + label;
            await ensureDir(a, path.slice(0, path.lastIndexOf("/")));
            check(!(await a.exists(path)), "existing-metadata");
            this.phase = "write-" + label;
            await a.writeBinary(path, bytes);
            this.phase = "read-back-" + label;
            const copy = new Uint8Array(await a.readBinary(path)),
                expected = new Uint8Array(bytes);
            check(
                copy.byteLength === expected.byteLength,
                "truncated-" + label
            );
            for (let i = 0; i < copy.length; i++)
                if (copy[i] !== expected[i]) check(false, "changed-" + label);
            dst.verifiedFiles++;
        }
        this.phase = "verify-branch";
        check(
            (await a.read(base + ".git/refs/heads/main")).trim() === meta.base,
            "branch-mismatch"
        );
        this.phase = "verify-config";
        check(
            (await a.read(base + ".git/config")).includes(
                "https://fixture.invalid/lab.git"
            ),
            "fixture-config"
        );
        if (meta.media) {
            this.phase = "read-binary-from-pack";
            // Use a separate bootstrap manager so that timed reads have a fresh adapter.
            const reader = manager(this.app, root);
            const { blob } = await reader.wrapFS(
                git.readBlob({ ...reader.getRepo(), oid: meta.media })
            );
            check(blob.byteLength === 4194304, "attachment-size");
            this.phase = "create-media-folder";
            await v.createFolder(base + "Media");
            this.phase = "create-attachment";
            const path = base + "Media/blob.bin";
            await v.createBinary(path, new Uint8Array(blob).buffer);
            this.phase = "verify-attachment";
            const content = new Uint8Array(await a.readBinary(path));
            check(content.length === blob.length, "truncated-attachment");
            for (let i = 0; i < blob.length; i++)
                if (blob[i] !== content[i]) check(false, "changed-attachment");
            dst.attachmentBytes = content.length;
        }
        dst.prepareMs = ms(start);
        this.phase = "prepared";
    }
    async edit(root, name, from, to) {
        this.active();
        const v = this.app.vault,
            note = v.getFileByPath(root + "/" + name);
        check(
            note && (await v.adapter.read(note.path)) === from,
            "note-changed"
        );
        await v.modify(note, to);
    }
    async save(stage) {
        this.active();
        const r = this.info;
        r.lastStep = stage;
        r.elapsedMs = ms(this.since);
        this.notice?.setMessage("Git Lab · " + stage);
        let s =
            title +
            "**" +
            r.state +
            "** · " +
            stage +
            "\n\n" +
            r.platform +
            " · Obsidian " +
            r.obsidian +
            " · Lab " +
            r.kit +
            " · Offline fixtures\n\n";
        if (fixture.device && r.setup.WASM?.reopenMs) {
            const w = r.setup.WASM;
            s +=
                "WASM showed the active edit in " +
                w.previewMs +
                " ms with " +
                w.pending +
                " files left to verify. Both edits were verified in " +
                w.initialStatusMs +
                " ms. A new manager took " +
                w.reopenMs +
                " ms and reused " +
                w.reopen.hits +
                " cached fingerprints.\n\n";
        }
        if (r.errors.length)
            s +=
                "One or more checks failed. The details below use fixed error codes. Keep this report and use a new extraction to retry.\n\n";
        if (r.resumeState) s += "Resume check · " + r.resumeState + "\n\n";
        if (fixture.device && r.afterReturn?.result === "PASS") {
            const x = r.afterReturn;
            s +=
                "First status after return took " +
                x.firstStatusMs +
                " ms with " +
                x.pending +
                " files left to verify. Editing and showing the change took " +
                x.editStatusMs +
                " ms. The full resume check took " +
                x.completeMs +
                " ms.\n\n";
        }
        if (r.bulk) {
            const median = [...r.bulk.checks].sort((a, b) => a - b)[3];
            s +=
                "Repeated status took " +
                median +
                " ms at the median. Staging " +
                r.bulk.notes +
                " notes took " +
                r.bulk.stageMs +
                " ms. The lab restored the original files and index.\n\n";
        }
        if (r.bulk?.background || r.cycles.some((x) => x.background))
            s +=
                "The app was hidden during a timed operation. Those timings may be unreliable.\n\n";
        if (r.cycles.length) {
            s +=
                "| Engine | Case | Total ms | Both status checks, ms | Result |\n|---|---|---:|---:|---|\n";
            const labels = {
                ff: "Fast-forward",
                merge: "Same-note merge",
                edit1: "Outgoing 1",
                edit2: "Outgoing 2",
                edit3: "Outgoing 3",
            };
            for (const x of r.cycles)
                s +=
                    "| " +
                    x.engine +
                    " | " +
                    labels[x.case] +
                    " | " +
                    x.totalMs +
                    " | " +
                    Math.round((x.status + x.final) * 10) / 10 +
                    " | " +
                    x.result +
                    " |\n";
        }
        if (r.setup.WASM?.setupMs)
            s +=
                "\nWASM setup took " +
                r.setup.WASM.setupMs +
                " ms, including the first copy.\n";
        if (fixture.device && r.foreground?.result === "PASS")
            s +=
                "\nDisk verification detected the same-size edit and confirmed restoration.\n";
        else if (r.foreground?.result === "PASS")
            s +=
                "\nThe worker detected the same-size edit after the file was copied into its mirror. The original contents were restored.\n";
        if (r.errors.length)
            s +=
                "\n" +
                r.errors
                    .map(
                        (e) =>
                            "- " + e.step + " · " + e.operation + " · " + e.code
                    )
                    .join("\n") +
                "\n";
        s +=
            "\nTimings include vault edits, Git operations and a simulated peer. This is an offline test. WASM capacity means allocated linear memory, not peak process memory. Frame gaps include WebView scheduling pauses.\n\n";
        s +=
            "Send this whole note. You can add the phone model and any visible freeze in your message.\n\n~~~json\n" +
            JSON.stringify(r, null, 2) +
            "\n~~~\n";
        const v = this.app.vault;
        const file = v.getFileByPath(reportPath);
        if (!file) {
            check(!(await v.adapter.exists(reportPath)), "existing-file");
            await v.create(reportPath, s);
        } else {
            check(
                this.owns &&
                    (await v.adapter.read(reportPath)) === this.previous,
                "report-changed"
            );
            await v.modify(file, s);
        }
        this.owns = true;
        this.previous = s;
    }
    monitor() {
        this.lastFrame = tick();
        const frame = () => {
            if (!this.running) return;
            if (!document.hidden && !this.hiddenAt) {
                if (fixture.device && performance.memory?.usedJSHeapSize)
                    this.info.sampledJsHeapBytes = Math.max(
                        this.info.sampledJsHeapBytes || 0,
                        performance.memory.usedJSHeapSize
                    );
                const dt = ms(this.lastFrame);
                this.info.maxFrameGapMs = Math.max(this.info.maxFrameGapMs, dt);
                if (this.tracing)
                    this.tracing.maxFrameGapMs = Math.max(
                        this.tracing.maxFrameGapMs,
                        dt
                    );
            }
            this.lastFrame = tick();
            this.frame = requestAnimationFrame(frame);
        };
        this.frame = requestAnimationFrame(frame);
    }
    async setup(root, meta) {
        const dst = (this.info.setup[root] = {});
        await this.provision(root, meta, dst);
        await this.save(root + " test files verified");
        const packs = {};
        for (const [n, encoded] of Object.entries(meta.packs)) {
            this.phase = "decode-peer-" + n;
            packs[n] = unpack(encoded);
            check(decode(packs[n].slice(0, 4)) === "PACK", "invalid-peer-pack");
        }
        this.phase = "create-peer";
        const peer = (labServer572 = new Peer(packs, meta.base));
        this.observePeer?.(root, peer);
        this.phase = "create-manager";
        const m = manager(this.app, root);
        this.phase = "verify-starting-commit";
        check((await getHead(m)) === meta.base, "wrong-local-head");
        await this.save(root + " starting engine");
        let w = null;
        if (root !== "JS") {
            w = this.mirror = new Mirror(this, root, peer, dst);
            await w.start();
        } else {
            this.phase = "initial-js-status";
            const t = tick();
            check(!(await m.status()).all.length, "dirty-js");
            dst.initialStatusMs = ms(t);
        }
        this.phase = "start-cycle";
        return { m, w, peer };
    }
    async compare(root) {
        const meta = fixture.big;
        const { w, m, peer } = await this.setup(root, meta);
        const a = this.app.vault.adapter;
        let first = meta.first,
            prev = meta.base;
        const status = async (expected) => {
            if (w) {
                check(
                    (await w.call(1, one)) === Number(expected),
                    "worker-status"
                );
                return;
            }
            const s = await m.status();
            check(
                s.all.length === Number(expected) &&
                    (!expected || s.changed[0]?.path === one),
                "js-status"
            );
            return s;
        };
        let row;
        const time = async (k, fn) => {
            const parent = this.phase;
            this.phase = k;
            const start = tick(),
                value = await fn();
            row[k] = ms(start);
            this.phase = parent;
            return value;
        };
        if (!w) {
            const fetch = m.fetch.bind(m);
            m.fetch = (...args) => time("fetch", () => fetch(...args));
        }
        for (const name of ["ff", "merge", "edit1", "edit2", "edit3"]) {
            const incoming = name === "ff" || name === "merge";
            const changed = name !== "ff";
            if (incoming) peer.change(meta, name);
            else peer.pack = peer.packs.empty;
            row = { engine: root, case: name, maxFrameGapMs: 0 };
            await this.save(root + " " + name);
            const n = peer.calls.length,
                pushes = peer.pushed.length;
            const hidden = this.info.backgrounds;
            this.tracing = row;
            const start = tick();
            if (changed) {
                const next = first + "Phone " + name + "\n";
                await time("save", () => this.edit(root, one, first, next));
                first = next;
                if (w) await time("copy", () => w.sync(one));
            }
            const s = await time("status", () => status(changed));
            if (changed) {
                await time("stage", () =>
                    w ? w.call(2, one) : m.stageAll({ status: s })
                );
                await time("commit", () =>
                    w ? w.call(3, name) : m.commit({ message: name })
                );
            }
            if (w) {
                await time("fetch", () => w.call(4));
                const code = await time("integrate", () => w.call(5));
                check(
                    code === (name === "ff" ? 1 : name === "merge" ? 2 : 0),
                    "worker-pull"
                );
            } else {
                const result = await time("pull", () => m.pull());
                check(
                    result.status === (incoming ? "updated" : "up-to-date"),
                    "js-pull"
                );
                row.integrate = Math.round((row.pull - row.fetch) * 10) / 10;
            }
            if (changed) {
                const result = await time("push", () =>
                    w ? w.call(7) : m.push()
                );
                check(w ? result === 0 : result.status === "pushed", "push");
            }
            await time("final", () => status(false));
            row.totalMs = ms(start);
            this.phase = "verify-cycle";
            row.background =
                this.info.backgrounds !== hidden || document.hidden;
            row.requests = peer.calls.length - n;
            row.pushBytes = changed ? peer.pushed.at(-1)?.length : 0;
            await wait(35);
            this.tracing = null;
            if (name === "merge") first = first.replace("Shared", "Desktop");
            const head = await getHead(m);
            const c = await inspect(m, head);
            check(c.tree === meta.trees[name], "native-tree");
            check(
                peer.head === head &&
                    peer.pushed.length === pushes + Number(changed),
                "receiver-tip"
            );
            check(
                !incoming || peer.calls.slice(n).some(([x]) => x === 2),
                "incoming-pack"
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
        if (w) {
            this.finalWasm = prev;
            await this.save("Simulated missed event");
            await this.probeStale(w, "foreground");
        } else {
            this.phase = "single-file-and-full-status";
            await this.save("JS partial staging");
            const a1 = first + "Staged\n",
                b = a1 + "Unstaged\n";
            await this.edit(root, one, first, a1);
            const direct = () =>
                m.wrapFS(
                    git.status({
                        ...m.getRepo(),
                        filepath: one,
                        refresh: false,
                    })
                );
            const display = (this.info.display = { singleMs: [], fullMs: [] });
            const single = async () => {
                const t = tick();
                display.singleCode = await direct();
                display.singleMs.push(ms(t));
            };
            let dirty;
            const full = async () => {
                const t = tick();
                dirty = await m.status();
                display.fullMs.push(ms(t));
                check(
                    dirty.changed.length === 1 && dirty.changed[0].path === one,
                    "display-path"
                );
            };
            for (let i = 0; i < 3; i++) {
                if (i % 2) {
                    await full();
                    await single();
                } else {
                    await single();
                    await full();
                }
            }
            check(display.singleCode === "*modified", "display-code");
            await this.edit(root, two, "Desktop\n", "Other edit\n");
            check((await direct()) === display.singleCode, "single-unexpected");
            const both = await m.status();
            check(
                both.changed.length === 2 &&
                    both.changed.some((f) => f.path === two),
                "second-path"
            );
            display.otherEditVisibleToFull = true;
            await this.edit(root, two, "Other edit\n", "Desktop\n");
            this.phase = "partial-staging";
            await m.stageAll({ status: dirty });
            await this.edit(root, one, a1, b);
            display.partiallyStagedCode = await direct();
            display.ambiguous =
                display.partiallyStagedCode === display.singleCode;
            const partial = await m.status();
            check(
                partial.changed.some((f) => f.path === one) &&
                    partial.staged.some((f) => f.path === one),
                "partial-state"
            );
            await this.edit(root, one, b, first);
            await m.stageAll({ status: await m.status() });
            check(!(await m.status()).all.length, "restore-index");
            this.info.partialStage = "PASS";
        }
        check((await getHead(m)) === prev, "unexpected-head");
    }
    async probeStale(w, kind) {
        this.phase = "check-stale-data";
        const a = this.app.vault.adapter;
        const before = "Desktop\n",
            after = "Changed\n";
        const res = (this.info[kind] = {});
        check((await w.call(1, two)) === 0, "initial-probe");
        await this.edit("WASM", two, before, after);
        try {
            res.unfedStatus = await w.call(1, two);
            check((await a.read("WASM/" + two)) === after, "write-probe");
            await w.sync(two);
            res.reconciledStatus = await w.call(1, two);
            check(res.reconciledStatus === 1, "missed-same-size-edit");
        } finally {
            await this.edit("WASM", two, after, before);
            await w.sync(two);
            res.restored = (await w.call(1, two)) === 0;
        }
        check(res.restored, "probe-restore");
        res.result = "PASS";
    }

    async replay() {
        const meta = fixture.small,
            { w, m, peer } = await this.setup("Replay", meta);
        this.phase = "create-two-commits";
        let text = meta.first;
        for (const msg of ["Phone one", "Phone two"]) {
            const next = text + msg + "\n";
            await this.edit("Replay", one, text, next);
            text = next;
            await w.sync(one);
            check((await w.call(1, one)) === 1, "replay-edit");
            await w.call(2, one);
            await w.call(3, msg);
        }
        const a = this.app.vault.adapter;
        const before = await getHead(m);
        this.phase = "conflict-fetch";
        peer.change(meta, "conflict");
        await w.call(4);
        for (const op of [5, 6]) {
            this.phase = op === 5 ? "merge-conflict" : "rebase-conflict";
            check((await w.call(op)) === 4, "missed-conflict");
            check(
                (await getHead(m)) === before &&
                    (await a.read("Replay/" + one)) === text &&
                    peer.pushed.length === 0 &&
                    (await w.call(1, one)) === 0,
                "conflict-mutation"
            );
            this.info[op === 5 ? "mergeConflict" : "rebaseConflict"] = "PASS";
        }
        await this.save("Two-commit rebase");
        this.phase = "replay-two-commits";
        peer.change(meta, "clean");
        await w.call(4);
        const begin = tick();
        check((await w.call(6)) === 3, "rebase");
        this.info.rebaseMs = ms(begin);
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
            (await a.read("Replay/" + one)) ===
                text.replace("Shared", "Desktop") &&
                (await w.call(1, one)) === 0,
            "rebase-content"
        );
        this.info.rebase = "PASS";
        await this.save("Rejected push");
        this.phase = "check-rejection";
        peer.reject = true;
        let rejected = false;
        const n = peer.calls.length;
        try {
            await w.call(7);
        } catch (e) {
            rejected = String(e).includes("simulated rejection");
        }
        check(
            rejected &&
                peer.calls.slice(n).some(([x]) => x === 4) &&
                !peer.pushed.length &&
                peer.head === meta.clean &&
                (await getHead(m)) === head,
            "rejection"
        );
        this.info.rejectedPush = "PASS";
        this.phase = "retry-push";
        peer.reject = false;
        await w.call(7);
        check(peer.head === head && peer.pushed.length === 1, "retry");
        this.info.retry = "PASS";
    }
    fail(e) {
        this.debug?.(e);
        const msg =
            typeof e?.labCode === "string" &&
            /^[a-z0-9-]{1,48}$/.test(e.labCode)
                ? e.labCode
                : classify(e);
        this.info.errors.push({
            step: this.info.lastStep,
            operation: this.phase || "startup",
            code: msg,
        });
    }
    async run() {
        if (this.running) return;
        this.modal?.close();
        this.running = true;
        this.since = tick();
        this.info = {
            kit: this.manifest.version,
            platform: obs.Platform.isIOSApp
                ? "iOS"
                : obs.Platform.isAndroidApp
                  ? "Android"
                  : obs.Platform.isMobile
                    ? "Mobile"
                    : "Desktop",
            obsidian: /^\d+(\.\d+){1,3}$/.test(obs.apiVersion)
                ? obs.apiVersion
                : "other",
            backend: "2.45.0",
            js: git.version(),
            wasm: "libgit2 1.9.4",
            notesPerRepo: 3000,
            attachmentBytes: 4194304,
            checksum: !!globalThis.crypto?.subtle,
            state: "RUNNING",
            cycles: [],
            setup: {},
            errors: [],
            backgrounds: 0,
            hiddenMs: 0,
            maxFrameGapMs: 0,
        };
        try {
            await this.safe();
            if (await this.app.vault.adapter.exists(reportPath)) {
                new obs.Notice(
                    "A report exists. Keep it and extract a fresh copy for another run.",
                    10000
                );
                return;
            }
            this.notice = new obs.Notice("Git Lab · Starting", 0);
            this.monitor();
            const indexStart = tick();
            this.info.indexedOnOpen = this.app.vault.getMarkdownFiles().length;
            while (
                this.app.vault.getMarkdownFiles().length < 6003 &&
                ms(indexStart) < 60000
            ) {
                this.active();
                this.notice.setMessage("Git Lab · Waiting for indexing");
                await wait(500);
            }
            this.info.indexWaitMs = ms(indexStart);
            this.info.indexedNow = this.app.vault.getMarkdownFiles().length;
            await this.save("Checking the test vault");
            check(git.version() === "1.45.13", "version");
            const order = fixture.device
                ? ["Replay", "JS", "WASM"]
                : ["JS", "Replay", "WASM"];
            for (const root of order) {
                try {
                    this.phase = "prepare-sample";
                    await this.save(root + " setup");
                    if (root === "Replay") await this.replay();
                    else await this.compare(root);
                    this.info.setup[root].result = "PASS";
                } catch (e) {
                    this.fail(e);
                    await this.save(root + " stopped during " + this.phase);
                } finally {
                    this.tracing = null;
                    if (root !== "WASM" || !this.info.setup.WASM?.result) {
                        this.mirror?.close();
                        this.mirror = null;
                    }
                    labServer572 = null;
                }
            }
            cancelAnimationFrame(this.frame);
            this.info.state = this.info.errors.length ? "INCOMPLETE" : "PASS";
            await this.save("Automatic checks finished");
            this.screen("done");
        } catch (e) {
            this.debug?.(e);
            if (this.owns && !this.stopped) {
                this.fail(e);
                this.info.state = "STOPPED";
                try {
                    await this.save("Stopped");
                } catch {}
            }
            new obs.Notice(
                "Git Lab stopped. Keep any report. Check extraction and indexing before retrying with a fresh copy.",
                15000
            );
        } finally {
            this.running = false;
            cancelAnimationFrame(this.frame);
            this.notice?.hide();
            if (!this.mirror || this.info.state !== "PASS") this.end();
            else
                this.expire = setTimeout(
                    () => {
                        if (!this.running) this.end();
                    },
                    15 * 60 * 1000
                );
        }
    }
    async resume() {
        if (this.running) return;
        if (
            !this.mirror ||
            !this.owns ||
            this.info.state !== "PASS" ||
            this.info.resumeState
        ) {
            new obs.Notice(
                "Run automatic checks first. Check resume is available once for 15 minutes after a pass.",
                8000
            );
            return;
        }
        clearTimeout(this.expire);
        this.modal?.close();
        this.running = true;
        try {
            await this.safe();
            this.phase = "resume-visibility";
            this.info.resumeState = "WAITING";
            this.info.state = "RESUME PENDING";
            await this.save("Waiting for background and return");
            const prev = this.info.backgrounds;
            this.notice = new obs.Notice(
                "Git Lab · Switch to another app now. Return in about 10 seconds.",
                0
            );
            const start = Date.now();
            while (
                !this.stopped &&
                ((this.info.backgrounds === prev &&
                    Date.now() - start < 25000) ||
                    document.hidden)
            )
                await wait(250);
            this.active();
            const observed = this.info.backgrounds > prev;
            this.info.resumeState = observed
                ? "RETURNED"
                : "NO VISIBILITY EVENT";
            this.notice.setMessage(
                "Git Lab · Checking the worker and saved files"
            );
            await this.save("Checking worker after resume");
            this.phase = "resume-branch";
            const m = manager(this.app, "WASM");
            check((await getHead(m)) === this.finalWasm, "resume-head");
            await this.probeStale(this.mirror, "afterReturn");
            this.info.resumeState = observed ? "PASS" : "NO VISIBILITY EVENT";
            this.info.state = "PASS";
            await this.save("Resume check finished");
            this.screen("resume");
        } catch (e) {
            this.fail(e);
            this.info.resumeState = "FAILED";
            this.info.state = "INCOMPLETE";
            try {
                await this.save("Resume check stopped");
            } catch {}
            new obs.Notice("Resume check stopped. Keep the report.", 9000);
        } finally {
            this.end();
        }
    }
};
