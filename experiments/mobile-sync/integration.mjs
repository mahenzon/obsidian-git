// macOS only. Exercise a build of the actual plugin through its public actions.
// Only the transport destination and the simulated platform change.
import fs from "node:fs";
import { join, resolve } from "node:path";
import { once } from "node:events";
import { spawn, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { ClassicLevel } from "classic-level";

const lab = import.meta.dirname;
const src = resolve(process.argv[2]);
const coldCommand = process.argv.includes("--cold-command");
const coldBackground = process.argv.includes("--cold-background");
const cold = coldCommand || coldBackground;
const dir = fs.mkdtempSync(join(lab, "integration-")),
    vault = join(dir, "vault"),
    plugin = join(vault, ".obsidian/plugins/obsidian-git"),
    profile = join(dir, "profile"),
    peer = join(dir, "peer"),
    remote = join(dir, "remote.git");
console.log(dir);
const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
};
const git = (cwd, ...args) =>
    execFileSync(
        "git",
        [
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "user.name=Tester",
            "-c",
            "user.email=test@example.invalid",
            ...args,
        ],
        { cwd, env, encoding: "utf8" }
    ).trim();
const g = (...args) => git(vault, ...args);
const json = (p, v) => fs.writeFileSync(p, JSON.stringify(v));
fs.mkdirSync(plugin, { recursive: true });
fs.mkdirSync(profile);
g("init", "-q", "-b", "topic/mobile");
fs.writeFileSync(join(vault, ".gitignore"), ".obsidian/\n.trash/\n*.ignored\n");
fs.writeFileSync(join(vault, "note.md"), "initial\n");
fs.writeFileSync(join(vault, "removed.md"), "remove\n");
for (let i = 0; i < 200; i++)
    fs.writeFileSync(join(vault, "file-" + i + ".md"), "Note " + i + "\n");
g("add", "--all");
g("commit", "-qm", "seed");
git(dir, "clone", "--bare", "-q", vault, remote);
git(dir, "clone", "-q", remote, peer);
g("config", "user.name", "Phone");
g("config", "user.email", "user@example.invalid");
g("remote", "add", "origin", "https://github.com/offline-fixture/lab.git");
g("update-ref", "refs/remotes/origin/topic/mobile", g("rev-parse", "HEAD"));
g("branch", "--set-upstream-to=origin/topic/mobile");
g("pack-refs", "--all");
const put = (path, text) => fs.writeFileSync(join(peer, path), text);
put("incoming.md", "from peer\n");
put("empty.md", "");
git(peer, "rm", "-q", "removed.md");
git(peer, "add", "--all");
git(peer, "commit", "-qm", "incoming");
git(peer, "push", "-q");
const upstream = git(remote, "rev-parse", "HEAD");
if (cold) {
    assert.equal(process.argv.length, 4);
    fs.writeFileSync(join(vault, "note.md"), "INITIAL\n");
    fs.writeFileSync(join(vault, "file-199.md"), "NOTE 199\n");
}
const auth = "Basic " + Buffer.from("tester:loopback-only").toString("base64");
let rejected = 0,
    accepted = 0;
const server = createServer(async (req, res) => {
    try {
        const u = new URL(req.url, "http://127.0.0.1");
        if (req.headers.authorization !== auth) {
            rejected++;
            res.writeHead(401);
            res.end();
            return;
        }
        const get = req.method === "GET";
        const service = get
            ? u.searchParams.get("service")
            : u.pathname.split("/").pop();
        assert(["git-upload-pack", "git-receive-pack"].includes(service));
        assert.equal(
            u.pathname,
            "/remote.git/" + (get ? "info/refs" : service)
        );
        accepted++;
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const data = execFileSync(
            "git",
            [
                "-c",
                "core.hooksPath=/dev/null",
                service.slice(4),
                "--stateless-rpc",
                ...(get ? ["--advertise-refs"] : []),
                remote,
            ],
            { input: Buffer.concat(chunks), env }
        );
        res.writeHead(200, {
            "Content-Type":
                "application/x-" +
                service +
                "-" +
                (get ? "advertisement" : "result"),
            "Cache-Control": "no-cache",
        });
        if (get) {
            const msg = "# service=" + service + "\n";
            res.write(
                (msg.length + 4).toString(16).padStart(4, "0") + msg + "0000"
            );
        }
        res.end(data);
    } catch (e) {
        console.error(e.message);
        res.writeHead(500);
        res.end();
    }
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
server.unref();
const address = "http://127.0.0.1:" + server.address().port + "/remote.git/";
const id = randomBytes(8).toString("hex");
const asar = "obsidian-1.16.2.asar";
fs.linkSync(fs.realpathSync(join(lab, asar)), join(profile, asar));
json(join(profile, "obsidian.json"), {
    updateDisabled: true,
    vaults: { [id]: { path: vault, ts: Date.now(), open: true } },
});
const db = new ClassicLevel(join(profile, "Local Storage/leveldb"), {
    valueEncoding: "buffer",
});
await db.open();
for (const [k, v] of Object.entries({
    "most-recently-installed-version": "1.16.2",
    ["enable-plugin-" + id]: "true",
}))
    await db.put("_app://obsidian.md\0\x01" + k, Buffer.from("\x01" + v));
await db.close();
for (const part of ["manifest.json", "styles.css"])
    fs.copyFileSync(join(src, part), join(plugin, part));
json(join(vault, ".obsidian/community-plugins.json"), ["obsidian-git"]);
json(join(plugin, "data.json"), {
    showedMobileNotice: true,
    showStatusBar: false,
    showBranchStatusBar: false,
    disablePopups: true,
    refreshSourceControl: false,
});
const code = fs
    .readFileSync(join(src, "main.js"), "utf8")
    .replaceAll('require("obsidian")', "labObs");
function probe({ vault, result, round }) {
    const io = require("node:fs");
    const assertion = (test, why) => {
        if (!test) throw Error(why);
    };
    const Base = module.exports.default ?? module.exports;
    module.exports = class extends Base {
        get useSimpleGit() {
            return false;
        }
        async onload() {
            assertion(
                this.app.vault.adapter.getBasePath() === vault,
                "unexpected vault"
            );
            this.localStorage.setWasmEnabled(round !== 2);
            if (round === 8) this.localStorage.setWasmRebase(true);
            this.localStorage.setUsername("tester");
            this.gitServerPassword.get = () =>
                round === 3 ? null : "loopback-only";
            const errors = [];
            this.displayError = (e) => errors.push(String(e));
            await super.onload();
            this.app.workspace.onLayoutReady(async () => {
                try {
                    assertion(await this.isAllInitialized(), "plugin startup");
                    const m = this.gitManager;
                    assertion(
                        !!m.metrics === (round !== 2),
                        "backend selection"
                    );
                    if (round === 8 || round === 9) {
                        const file = this.app.vault.getFileByPath("note.md");
                        await this.app.workspace.getLeaf(false).openFile(file);
                        const start = performance.now();
                        const preview = await this.updateCachedStatus(true);
                        const pending = m.metrics.remaining;
                        assertion(
                            preview.verifying &&
                                pending > 0 &&
                                preview.changed.some(
                                    (f) => f.path === "note.md"
                                ) &&
                                !preview.changed.some(
                                    (f) => f.path === "file-199.md"
                                ),
                            "initial preview"
                        );
                        if (round === 8) {
                            const result = await this.gitActions.commitAndSync({
                                fromAutoBackup: false,
                                mode: "all",
                                commitMessage: "cold sync",
                            });
                            assertion(
                                result.status === "success" &&
                                    result.value.status === "synced",
                                "cold sync failed " + JSON.stringify(result)
                            );
                        } else {
                            // A failed operation closes the worker. Exercise its
                            // automatic recovery while the view is provisional.
                            this.gitServerPassword.get = () => "wrong";
                            let denied = false;
                            try {
                                await m.fetch();
                            } catch (error) {
                                denied = String(error).includes(
                                    "authentication failed"
                                );
                            }
                            assertion(denied, "injected fetch did not fail");
                            this.gitServerPassword.get = () => "loopback-only";
                            // No further status call from the test. The manager must
                            // trigger a refresh and publish both edits by itself.
                            while (
                                this.cachedStatus?.verifying &&
                                performance.now() - start < 10000
                            )
                                await new Promise((resolve) =>
                                    setTimeout(resolve, 20)
                                );
                            assertion(
                                !this.cachedStatus?.verifying &&
                                    this.cachedStatus?.changed.length === 2 &&
                                    this.cachedStatus?.changed.some(
                                        (f) => f.path === "file-199.md"
                                    ),
                                "autonomous completion"
                            );
                        }
                        assertion(
                            !m.metrics.remaining && !errors.length,
                            "unfinished check"
                        );
                        io.writeFileSync(
                            result,
                            JSON.stringify({
                                round,
                                ok: true,
                                pending,
                                ms: performance.now() - start,
                            })
                        );
                        return;
                    }
                    let peakPrivateKiB = 0;
                    const sample = async () => {
                        const memory = await process.getProcessMemoryInfo?.();
                        if (memory?.private)
                            peakPrivateKiB = Math.max(
                                peakPrivateKiB,
                                memory.private
                            );
                    };
                    await sample();
                    const timer = setInterval(() => void sample(), 100);
                    if (round === 4 || round === 6) {
                        // Pause past immutable objects, before the index is installed.
                        await this.app.vault.modify(
                            this.app.vault.getFileByPath("note.md"),
                            "interrupted\n"
                        );
                        const a = this.app.vault.adapter,
                            write = a.writeBinary.bind(a);
                        a.writeBinary = async (path, bytes, ...rest) => {
                            if (path === ".git/index") {
                                io.writeFileSync(
                                    result,
                                    JSON.stringify({
                                        round,
                                        ok: true,
                                        checkpoint: "before-index",
                                    })
                                );
                                return new Promise(() => {});
                            }
                            return write(path, bytes, ...rest);
                        };
                        if (round === 6)
                            await m.commitAll({
                                message: "recovered commit",
                                status: await m.status(),
                            });
                        else await m.stage("note.md", false);
                        throw Error("Did not intercept index update");
                    }
                    if (round === 7) {
                        assertion(
                            !(await m.status()).all.length,
                            "recovered commit dirty"
                        );
                        io.writeFileSync(
                            result,
                            JSON.stringify({ round, ok: true, recovered: true })
                        );
                        return;
                    }
                    if (round === 5) {
                        const s = await m.status();
                        assertion(
                            s.staged.length === 1 &&
                                s.staged[0].path === "note.md" &&
                                s.changed.length === 0,
                            "staged change lost " + JSON.stringify(s.all)
                        );
                        io.writeFileSync(
                            result,
                            JSON.stringify({ round, ok: true, recovered: true })
                        );
                        return;
                    }
                    const t = performance.now();
                    const status = await m.status();
                    const start = performance.now() - t;
                    assertion(
                        !status.all.length,
                        "unexpected changes " +
                            JSON.stringify(status.all.slice(0, 4))
                    );
                    const initial = m.metrics;
                    if (round === 0) {
                        // Change equal-length ignore rules while keeping both paths identical.
                        const vault = this.app.vault;
                        const store = vault.adapter;
                        const exclude = ".git/info/exclude";
                        const previous = (await store.exists(exclude))
                            ? await store.read(exclude)
                            : null;
                        const left = await vault.create("left1.md", "L");
                        const right = await vault.create("right.md", "R");
                        const checkIgnored = async (hidden, visible) => {
                            await store.write(exclude, hidden + "\n");
                            const rows = (await m.status()).changed;
                            assertion(
                                rows.length === 1 && rows[0].path === visible,
                                "stale exclude"
                            );
                        };
                        await checkIgnored(left.path, right.path);
                        await checkIgnored(right.path, left.path);
                        if (previous === null) await store.remove(exclude);
                        else await store.write(exclude, previous);
                        await vault.delete(left);
                        await vault.delete(right);
                        assertion(
                            !(await m.status()).all.length,
                            "stale untracked files"
                        );
                        this.gitServerPassword.get = () => "wrong";
                        let denied = false;
                        try {
                            await m.fetch();
                        } catch (e) {
                            denied = String(e).includes(
                                "authentication failed"
                            );
                        }
                        assertion(denied, "auth rejection");
                        this.gitServerPassword.get = () => "loopback-only";
                        const pull = await m.pull();
                        assertion(
                            pull.status === "updated" &&
                                pull.files.length === 3,
                            "pull"
                        );
                        const a = this.app.vault.adapter;
                        assertion(
                            !(await a.exists("removed.md")) &&
                                (await a.read("incoming.md")) ===
                                    "from peer\n" &&
                                (await a.read("empty.md")) === "",
                            "pull files"
                        );
                        await this.app.vault.modify(
                            this.app.vault.getFileByPath("note.md"),
                            "phone\n"
                        );
                        await this.app.vault.create(
                            "ignored.ignored",
                            "private\n"
                        );
                        const synced = await this.gitActions.commitAndSync({
                            fromAutoBackup: false,
                            mode: "all",
                            commitMessage: "from mobile manager",
                        });
                        assertion(
                            synced.status === "success" &&
                                synced.value.status === "synced",
                            "sync " + JSON.stringify(synced)
                        );
                        assertion(
                            !(await m.status()).all.length,
                            "dirty after sync"
                        );
                        // These three commits together leave the original tree.
                        const note = this.app.vault.getFileByPath("note.md");
                        const edit = (text) =>
                            this.app.vault.modify(note, text + "\n");
                        const count = m.metrics.journalWrites;
                        await edit("template");
                        await m.commitAll({
                            status: await m.status(),
                            message: "template {{numFiles}} {{files}}",
                        });
                        assertion(
                            m.metrics.journalWrites - count === 2,
                            "template must see staged index"
                        );
                        await edit("staged");
                        await m.stage("note.md", false);
                        await edit("phone");
                        await m.commitAll({
                            status: await m.status(),
                            message: "pre-staged",
                            selection: { mode: "exclude", globs: ["note.md"] },
                        });
                        const partial = await m.status();
                        assertion(
                            partial.staged.length === 0 &&
                                partial.changed.length === 1,
                            "selection lost edit"
                        );
                        await m.commitAll({
                            status: partial,
                            message: "restore",
                            selection: { mode: "include", globs: ["note.md"] },
                        });
                        const pushed = await m.push();
                        assertion(
                            pushed.status === "pushed" && pushed.files === 0,
                            "net-zero push"
                        );
                        assertion(
                            (await m.push()).status === "up-to-date",
                            "repeated push"
                        );
                        await new Promise((resolve) =>
                            setTimeout(resolve, 1700)
                        );
                    }
                    let fetchMs;
                    if (round === 3) {
                        const begin = performance.now();
                        await m.fetch();
                        fetchMs = performance.now() - begin;
                    }
                    clearInterval(timer);
                    await sample();
                    assertion(!errors.length, "error notices");
                    io.writeFileSync(
                        result,
                        JSON.stringify({
                            round,
                            initial,
                            start,
                            fetchMs,
                            peakPrivateKiB,
                            ok: true,
                        })
                    );
                } catch (e) {
                    io.writeFileSync(
                        result,
                        JSON.stringify({ error: e.stack, errors })
                    );
                }
            });
        }
    };
}
try {
    const live = process.argv.includes("--github-read");
    const combined = process.argv.includes("--combined-interruption");
    const interruption = combined || process.argv.includes("--interruption");
    for (const round of cold
        ? [coldCommand ? 8 : 9]
        : live
          ? [3]
          : combined
            ? [6, 7]
            : interruption
              ? [4, 5]
              : [0, 1, 2]) {
        if (round === 3) {
            g(
                "config",
                "remote.origin.url",
                "https://github.com/Vinzent03/obsidian-git.git"
            );
            g("config", "branch.topic/mobile.merge", "refs/heads/master");
        }
        const result = join(dir, "result-" + round + ".json");
        const prefix =
            round === 3
                ? 'const labObs=Object.create(require("obsidian"),{requestUrl:{value:options=>{const target="https://github.com/Vinzent03/obsidian-git.git/";if(![target+"info/refs?service=git-upload-pack",target+"git-upload-pack"].includes(options.url)||options.headers.Authorization)throw Error("only anonymous fetch allowed");return require("obsidian").requestUrl(options)}}});\n'
                : 'const labObs=Object.create(require("obsidian"),{requestUrl:{value:options=>{const target="https://github.com/offline-fixture/lab.git/";if(!options.url.startsWith(target))throw Error("unexpected destination");return require("obsidian").requestUrl({...options,url:' +
                  JSON.stringify(address) +
                  "+options.url.slice(target.length)})}}});\n";
        fs.writeFileSync(
            join(plugin, "main.js"),
            prefix +
                code +
                "\n;(" +
                probe.toString() +
                ")(" +
                JSON.stringify({ round, result, vault }) +
                ");\n"
        );
        const fd = fs.openSync(join(dir, "app-" + round + ".log"), "w");
        const proc = spawn(
            "/Applications/Obsidian.app/Contents/MacOS/Obsidian",
            [
                "--user-data-dir=" + profile,
                "--tag=obsidian-git-integration",
                "--disable-background-timer-throttling",
                "--disable-renderer-backgrounding",
            ],
            { stdio: ["ignore", fd, fd] }
        );
        try {
            const start = Date.now();
            while (
                !fs.existsSync(result) &&
                proc.exitCode === null &&
                Date.now() - start < 35000
            )
                await delay(200);
            const report = JSON.parse(fs.readFileSync(result));
            console.log(report);
            assert(report.ok);
            if (round === 1) assert(report.initial.hits >= 200);
        } finally {
            if (proc.exitCode === null) {
                proc.kill(round === 4 || round === 6 ? "SIGKILL" : "SIGTERM");
                await Promise.race([once(proc, "exit"), delay(3000)]);
            }
            fs.closeSync(fd);
        }
        if (round === 9) {
            assert.equal(g("diff", "--name-only"), "file-199.md\nnote.md");
            assert.equal(g("log", "-1", "--format=%s"), "seed");
            console.log(
                "PASS failed fetch restarted verification and the view published both edits automatically"
            );
            continue;
        }
        if (round === 8) {
            assert.equal(g("status", "--porcelain"), "");
            assert.equal(
                g("rev-parse", "HEAD"),
                git(remote, "rev-parse", "HEAD")
            );
            assert.equal(g("rev-parse", "HEAD^"), upstream);
            assert.equal(g("log", "-1", "--format=%s"), "cold sync");
            assert.equal(g("rev-list", "--merges", "HEAD"), "");
            assert.equal(
                g("for-each-ref", "--format=%(refname)", "refs/obsidian-backup")
                    .split("\n")
                    .filter(Boolean).length,
                1
            );
            for (const repo of [remote, vault]) {
                assert.equal(git(repo, "show", "HEAD:note.md"), "INITIAL");
                assert.equal(git(repo, "show", "HEAD:file-199.md"), "NOTE 199");
                assert.equal(
                    git(repo, "show", "HEAD:incoming.md"),
                    "from peer"
                );
                git(repo, "fsck", "--strict", "--no-dangling");
            }
            assert(accepted >= 3);
            console.log(
                "PASS immediate Commit All and Sync included both edits, rebased and pushed to authenticated local peer"
            );
            continue;
        }
        if (round === 4 || round === 6) {
            assert.equal(g("diff", "--cached", "--name-only"), "");
            assert.equal(g("diff", "--name-only"), "note.md");
            continue;
        }
        if (round === 7) {
            assert.equal(g("show", "HEAD:note.md"), "interrupted");
            assert.equal(g("log", "-1", "--format=%s"), "recovered commit");
            assert.equal(g("log", "-1", "--format=%s", "HEAD^"), "seed");
            assert.equal(g("status", "--porcelain"), "");
            g("fsck", "--strict", "--no-dangling");
            console.log(
                "PASS forced exit during combined commit, recovered tip, index, contents and fsck"
            );
            continue;
        }
        if (round === 5) {
            assert.equal(g("show", ":note.md"), "interrupted");
            assert.equal(g("diff", "--cached", "--name-only"), "note.md");
            assert.equal(g("diff", "--name-only"), "");
            g("fsck", "--strict", "--no-dangling");
            console.log(
                "PASS forced exit before index update, restart, exact staged content and fsck"
            );
            continue;
        }
        assert.equal(g("status", "--porcelain"), "");
        if (round === 3) {
            const tip = g("rev-parse", "refs/remotes/origin/master");
            assert.equal(g("cat-file", "-t", tip), "commit");
            assert.equal(g("log", "-1", "--format=%s"), "seed");
            g("fsck", "--strict", "--no-dangling");
            console.log("PASS anonymous GitHub fetch and fsck", tip);
            continue;
        }
        assert.equal(g("rev-parse", "HEAD"), git(remote, "rev-parse", "HEAD"));
        assert.equal(g("log", "-1", "--format=%s"), "restore");
        assert.equal(
            g("log", "-1", "--format=%s", "HEAD~2"),
            "template 1 M note.md"
        );
        assert.equal(
            g("log", "-1", "--format=%s", "HEAD~3"),
            "from mobile manager"
        );
        assert.equal(g("show", "HEAD~1:note.md"), "staged");
        assert.equal(
            g("rev-parse", "HEAD^{tree}"),
            g("rev-parse", "HEAD~3^{tree}")
        );
        assert.equal(g("log", "-1", "--format=%an"), "Phone");
        assert.equal(g("ls-files", "ignored.ignored"), "");
        for (const repo of [remote, vault])
            git(repo, "fsck", "--strict", "--no-dangling");
    }
    if (!live && !interruption && !cold) {
        assert.equal(rejected, 1);
        assert(accepted >= 5);
        console.log(
            "PASS authenticated local sync, template, staged selection, net-zero push, reopen and JS fallback",
            { accepted, rejected }
        );
    }
} finally {
    server.close();
}
