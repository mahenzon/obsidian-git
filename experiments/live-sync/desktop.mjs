// Standalone macOS smoke test. Both application profiles are disposable.
// --github-read permits anonymous upload-pack only. Push is intercepted.
import fs from "node:fs";
import { join, resolve } from "node:path";
import { once } from "node:events";
import { spawn, execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { ClassicLevel } from "classic-level";

const [kit, fixture] = process.argv.slice(2).map((p) => resolve(p));
const mode = process.argv[4] || "local";
assert(
    [
        "local",
        "--github-read",
        "--dirty",
        "--denied",
        "--wrong-remote",
        "--no-secret",
        "--extra-commit",
        "--js-proxy",
        "--js-pushurl",
        "--second-timeout",
    ].includes(mode)
);
const f = JSON.parse(fs.readFileSync(join(fixture, "fixture.json")));
const dir = fs.mkdtempSync(join(kit, "run-"));
console.log(dir);
execFileSync("unzip", ["-q", join(kit, "Git-Live-2.5.zip"), "-d", dir]);
const vault = join(dir, "Git Live 2.5"),
    profile = join(dir, "profile"),
    remote = join(dir, "remote.git");
fs.mkdirSync(profile);
const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
};
const git = (cwd, ...args) =>
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
        cwd,
        env,
        encoding: "utf8",
    }).trim();
git(dir, "clone", "--bare", "-q", "--no-local", join(fixture, "peer"), remote);
const auth =
    "Basic " +
    Buffer.from(f.url.split("/")[3] + ":loopback-only").toString("base64");
let accepted = 0,
    rejected = 0;
const server = createServer(async (req, res) => {
    try {
        const u = new URL(req.url, "http://127.0.0.1");
        const get = req.method === "GET";
        const service = get
            ? u.searchParams.get("service")
            : u.pathname.split("/").pop();
        assert(["git-upload-pack", "git-receive-pack"].includes(service));
        assert.equal(
            u.pathname,
            "/remote.git/" + (get ? "info/refs" : service)
        );
        if (
            !(service === "git-upload-pack" && !req.headers.authorization) &&
            (mode === "--denied" || req.headers.authorization !== auth)
        ) {
            rejected++;
            res.writeHead(401);
            res.end();
            return;
        }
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
const src = fs.realpathSync(join(kit, "..", asar));
assert.equal(
    createHash("sha256").update(fs.readFileSync(src)).digest("base64"),
    "LNDuWJxIcLJcWdciSD0789IQ2f9MV3Uzbr8BdYb0jYQ="
);
fs.linkSync(src, join(profile, asar));
fs.writeFileSync(
    join(profile, "obsidian.json"),
    JSON.stringify({
        updateDisabled: true,
        vaults: { [id]: { path: vault, ts: Date.now(), open: true } },
    })
);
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

function instrument({ mode, dir, vault, regular }) {
    const fs = require("node:fs");
    const log = (s) => fs.appendFileSync(dir + "/trace", String(s) + "\n");
    const Base = module.exports.default ?? module.exports;
    if (regular) {
        module.exports = class extends Base {
            get useSimpleGit() {
                return false;
            }
            async init(opts) {
                await super.init(opts);
                const m = this.gitManager;
                if (
                    mode === "--second-timeout" &&
                    this.settings.basePath === "JsRepo"
                ) {
                    const push = m.push.bind(m);
                    m.push = async () => {
                        await push();
                        throw Error("simulated timeout");
                    };
                }
                if (mode === "--extra-commit") {
                    const commit = m.commit.bind(m);
                    m.commit = (opts) =>
                        commit({ ...opts, message: "Unexpected message" });
                }
                if (mode === "--github-read")
                    m.push = async () => {
                        log("push intercepted");
                        throw Error("NO PUSH");
                    };
            }
            async onload() {
                await super.onload();
                this.settings.gitServerPasswordSecret = "fixture-test";
                this.gitServerPassword.get = () =>
                    mode === "--github-read" ? null : "loopback-only";
            }
        };
        return;
    }
    module.exports = class extends Base {
        async onload() {
            if (this.app.vault.adapter.getBasePath() !== vault)
                throw Error("wrong test vault");
            await super.onload();
            this.app.workspace.onLayoutReady(async () => {
                try {
                    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
                    const button = async (id) => {
                        for (let i = 0; i < 200; i++) {
                            const b = this.modal?.contentEl.querySelector(
                                '[data-live="' + id + '"]'
                            );
                            if (b?.isConnected && !this.running) {
                                log("click " + id);
                                b.click();
                                return;
                            }
                            await wait(50);
                        }
                        throw Error(
                            "missing " +
                                id +
                                " " +
                                this.modal?.contentEl.textContent
                        );
                    };
                    const again = fs.existsSync(dir + "/first");
                    await wait(900);
                    if (!again) {
                        await button("prepare");
                        while (this.running) await wait(100);
                        const p = this.app.plugins.getPlugin("obsidian-git");
                        if (!p || !(await p.isAllInitialized()))
                            throw Error(
                                "Git startup " +
                                    this.modal?.contentEl.textContent
                            );
                        if (mode === "--js-proxy" || mode === "--js-pushurl") {
                            fs.appendFileSync(
                                vault + "/JsRepo/.git/config",
                                mode === "--js-proxy"
                                    ? "\n[http]\n\tcorsProxy = https://invalid.example\n"
                                    : '\n[remote "origin"]\n\tpushurl = https://invalid.example/other.git\n'
                            );
                        }
                        if (mode === "--no-secret")
                            p.settings.gitServerPasswordSecret = "";
                        if (mode === "--wrong-remote")
                            await p.gitManager.setConfig(
                                "remote.origin.url",
                                "https://github.com/invalid/wrong.git"
                            );
                        if (mode === "--dirty")
                            await this.app.vault.create(
                                "TestRepo/extra.md",
                                "private marker"
                            );
                        await this.show();
                        await button("run");
                    } else if (mode === "--second-timeout") {
                        if (
                            !this.modal?.contentEl.querySelector(
                                '[data-live="report"]'
                            ) ||
                            this.modal.contentEl.querySelector(
                                '[data-live="run"],[data-live="reopen"]'
                            )
                        )
                            throw Error("unexpected retry");
                    } else await button("reopen");
                    while (this.running) await wait(100);
                    log(this.modal?.contentEl.textContent);
                    fs.writeFileSync(
                        dir + (again ? "/second" : "/first"),
                        JSON.stringify(this.data ?? {})
                    );
                } catch (e) {
                    log(e.stack);
                    fs.writeFileSync(dir + "/failed", "error");
                }
            });
        }
        async step(name, fn) {
            try {
                return await super.step(name, fn);
            } catch (error) {
                log("debug " + String(error.stack || error).slice(0, 600));
                throw error;
            }
        }
        async save(state, code) {
            log(this.data.phase + " " + state + " " + (code || ""));
            return super.save(state, code);
        }
    };
}
function route({ url, address, mode }) {
    return (options) => {
        if (!options.url.startsWith(url + "/"))
            throw Error("wrong test destination");
        const suffix = options.url.slice(url.length + 1);
        if (mode === "--github-read") {
            if (
                ![
                    "git-upload-pack",
                    "info/refs?service=git-upload-pack",
                ].includes(suffix) ||
                options.headers?.Authorization
            )
                throw Error("anonymous reads only");
            return require("obsidian").requestUrl(options);
        }
        return require("obsidian").requestUrl({
            ...options,
            url: address + suffix,
        });
    };
}
for (const name of ["obsidian-git", "git-live-checks"]) {
    const path = join(vault, ".obsidian/plugins", name, "main.js");
    const js = fs
        .readFileSync(path, "utf8")
        .replaceAll('require("obsidian")', "labObs");
    const prefix =
        'const labObs=Object.create(require("obsidian"),{requestUrl:{value:(' +
        route.toString() +
        ")(" +
        JSON.stringify({ url: f.url, address, mode }) +
        ")}});\n";
    fs.writeFileSync(
        path,
        prefix +
            js +
            "\n;(" +
            instrument.toString() +
            ")(" +
            JSON.stringify({
                mode,
                dir,
                vault,
                regular: name === "obsidian-git",
            }) +
            ");\n"
    );
}
let stoppedReport;
for (const stage of ["local", "--second-timeout"].includes(mode)
    ? ["first", "second"]
    : ["first"]) {
    const out = join(dir, stage);
    const fd = fs.openSync(join(dir, stage + ".log"), "w");
    const child = spawn(
        "/Applications/Obsidian.app/Contents/MacOS/Obsidian",
        [
            "--user-data-dir=" + profile,
            "--tag=obsidian-live-check",
            "--disable-background-timer-throttling",
            "--disable-renderer-backgrounding",
        ],
        { stdio: ["ignore", fd, fd] }
    );
    try {
        const start = Date.now();
        while (
            !fs.existsSync(out) &&
            !fs.existsSync(join(dir, "failed")) &&
            child.exitCode === null &&
            Date.now() - start < 180000
        )
            await delay(250);
        console.log(fs.readFileSync(join(dir, "trace"), "utf8").slice(-1200));
        const result = JSON.parse(fs.readFileSync(out));
        const report = fs.readFileSync(
            join(vault, "Git Live report.md"),
            "utf8"
        );
        assert.doesNotMatch(
            report,
            /\/Users|loopback-only|fixture-test|private marker|@|https?:|Authorization/
        );
        if (mode === "--github-read") {
            assert.equal(result.phase, "WASM · Push");
            assert(
                fs
                    .readFileSync(join(dir, "trace"), "utf8")
                    .includes("push intercepted")
            );
        } else if (mode === "--no-secret" || mode === "--wrong-remote") {
            assert.equal(
                result.error,
                mode === "--no-secret" ? "select-git-secret" : "wrong-target"
            );
            assert.equal(accepted + rejected, 0);
        } else if (mode === "--js-proxy" || mode === "--js-pushurl") {
            assert.equal(result.phase, "JS · Preflight");
            assert.equal(result.error, "wrong-target");
        } else if (mode === "--second-timeout") {
            if (stage === "first") {
                assert.equal(result.state, "STOPPED");
                assert.deepEqual(result.publication, {
                    "live-wasm": "verified",
                    "live-js": "unconfirmed",
                });
                assert.equal(result.error, "timeout");
                stoppedReport = report;
            } else assert.equal(report, stoppedReport);
            for (const branch of ["live-wasm", "live-js"])
                assert.equal(
                    git(remote, "rev-parse", branch + "^{tree}"),
                    f.trees.merge2
                );
        } else if (mode === "--extra-commit") {
            assert.equal(result.error, "unexpected-commit");
        } else if (mode === "--dirty")
            assert.equal(result.error, "dirty-worktree");
        else if (mode === "--denied") {
            assert.equal(result.error, "login");
            assert(rejected === 1);
        } else {
            assert.equal(result.state, "PASS");
            for (const [label, folder, branch] of [
                ["WASM", "TestRepo", "live-wasm"],
                ["JS", "JsRepo", "live-js"],
            ]) {
                const work = join(vault, folder);
                assert.equal(git(work, "status", "--porcelain"), "");
                assert.equal(
                    git(remote, "rev-parse", branch + "^{tree}"),
                    f.trees.merge2
                );
                assert.equal(
                    git(work, "rev-parse", "HEAD"),
                    git(remote, "rev-parse", branch)
                );
                git(work, "fsck", "--strict", "--no-dangling");
                if (stage === "first") {
                    assert.equal(
                        result.candidates[label],
                        git(remote, "rev-parse", branch)
                    );
                    assert.equal(result.publication[branch], "verified");
                    const row = (name) =>
                        result.steps.find(
                            (s) => s.name === label + " · " + name
                        );
                    for (const name of [
                        "Manager startup",
                        "Initial status",
                        "Warm status",
                        "Fetch",
                        "Fast-forward pull",
                        "Note stage",
                        "Note commit",
                        "Same-note merge pull",
                        "Push",
                    ])
                        assert(row(name));
                }
            }
            if (stage === "first") {
                const conflicts = result.steps.find(
                    (s) =>
                        s.name === "Replay · Conflicts preserve local changes"
                );
                assert(conflicts && conflicts.reads < 100);
                assert(
                    result.steps.some(
                        (s) => s.name === "Replay · Interrupted write recovery"
                    )
                );
            }
            assert.equal(
                git(join(vault, "Replay"), "rev-parse", "HEAD^{tree}"),
                f.trees.replay2
            );
            git(remote, "fsck", "--strict", "--no-dangling");
        }
        for (const [name, id] of Object.entries(f.refs))
            if (
                !["local", "--second-timeout"].includes(mode) ||
                !["live-js", "live-wasm"].includes(name)
            )
                assert.equal(git(remote, "rev-parse", name), id);
    } finally {
        if (child.exitCode === null && child.signalCode === null) {
            const exited = once(child, "exit");
            child.kill("SIGTERM");
            await Promise.race([exited, delay(2500)]);
            if (child.exitCode === null && child.signalCode === null)
                child.kill("SIGKILL");
            await exited;
        }
        fs.closeSync(fd);
    }
}
server.close();
console.log("PASS", mode, { accepted, rejected });
