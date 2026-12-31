import fs from "node:fs";
import { join } from "node:path";
import { once } from "node:events";
import { spawn, execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";

import { setTimeout as delay } from "node:timers/promises";
import { ClassicLevel } from "classic-level";
import assert from "node:assert/strict";

const lab = import.meta.dirname;
const dir = fs.mkdtempSync(join(lab, "lab-run-"));
const device = process.env.DEVICE === "1";
const title = device ? "Git Lab 2.3" : "Git Lab 1.1";
const vault = join(dir, title),
    profile = join(dir, "profile");
const result = join(dir, "done.json"),
    progress = join(dir, "log.txt"),
    start = Date.now();
const json = (p, v) => fs.writeFileSync(p, JSON.stringify(v));
console.log(dir);
execFileSync("unzip", ["-q", join(lab, title + ".zip"), "-d", dir]);
for (const name of ["WASM", "JS", "Replay"]) {
    for (const part of [".git", ".gitignore", "Media"])
        assert(!fs.existsSync(join(vault, name, part)));
}
fs.mkdirSync(profile);
const vaultId = randomBytes(8).toString("hex");
const app = "1.16.2",
    name = "obsidian-" + app + ".asar";
const asar = fs.readFileSync(join(lab, name));
assert.equal(
    createHash("sha256").update(asar).digest("base64"),
    "LNDuWJxIcLJcWdciSD0789IQ2f9MV3Uzbr8BdYb0jYQ="
);
fs.linkSync(fs.realpathSync(join(lab, name)), join(profile, name));
json(join(profile, "obsidian.json"), {
    updateDisabled: true,
    vaults: { [vaultId]: { path: vault, ts: Date.now(), open: true } },
});
const db = new ClassicLevel(join(profile, "Local Storage/leveldb"), {
    valueEncoding: "buffer",
});
await db.open();
for (const [k, v] of Object.entries({
    "most-recently-installed-version": app,
    ["enable-plugin-" + vaultId]: "true",
}))
    await db.put("_app://obsidian.md\0\x01" + k, Buffer.from("\x01" + v));
await db.close();

function probe({ vault, result, progress, dir, resume }) {
    const Base = module.exports;
    const io = require("fs"),
        log = (s) => io.appendFileSync(progress, String(s) + "\n");
    module.exports = class extends Base {
        async onload() {
            if (this.app.vault.adapter.getBasePath() !== vault)
                throw Error("Unexpected vault");
            this.debug = (e) =>
                log("ERROR " + String(e.stack || e).slice(0, 1000));
            const peers = {};
            this.observePeer = (root, peer) => (peers[root] = peer);
            if (resume === "storage") {
                const adapter = this.app.vault.adapter;
                const read = adapter.read.bind(adapter);
                adapter.read = async (path, ...args) => {
                    if (path.endsWith("/.git/refs/heads/main"))
                        throw Object.assign(
                            Error(
                                "sensitive-example /storage/private/device/notes"
                            ),
                            { code: "EACCES" }
                        );
                    return read(path, ...args);
                };
            }
            if (resume === "corrupt") {
                const adapter = this.app.vault.adapter;
                const read = adapter.readBinary.bind(adapter);
                adapter.readBinary = async (path, ...args) => {
                    const bytes = await read(path, ...args);
                    return path.endsWith(".pack") ? bytes.slice(0, -1) : bytes;
                };
            }
            await super.onload();
            this.app.workspace.onLayoutReady(async () => {
                try {
                    log("ready");
                    await new Promise((resolve) => setTimeout(resolve, 700));
                    const button = (kind) => {
                        const b = this.modal?.contentEl.querySelector(
                            '[data-lab="' + kind + '"]'
                        );
                        if (!b || !b.isConnected)
                            throw Error("missing " + kind);
                        b.click();
                    };
                    if (resume === "foreground") {
                        if (
                            !this.app.commands.executeCommandById(
                                "git-sync-lab:run"
                            )
                        )
                            throw Error("command missing");
                    } else button("run");
                    while (this.running)
                        await new Promise((resolve) => setTimeout(resolve, 60));
                    if (
                        this.info.state === "PASS" &&
                        resume &&
                        resume !== "fault"
                    ) {
                        button("resume");
                        if (resume === "synthetic") {
                            await new Promise((resolve) =>
                                setTimeout(resolve, 500)
                            );
                            Object.defineProperty(document, "hidden", {
                                value: true,
                                configurable: true,
                            });
                            document.dispatchEvent(
                                new Event("visibilitychange")
                            );
                            await new Promise((resolve) =>
                                setTimeout(resolve, 700)
                            );
                            delete document.hidden;
                            document.dispatchEvent(
                                new Event("visibilitychange")
                            );
                        }
                        while (this.running)
                            await new Promise((resolve) =>
                                setTimeout(resolve, 60)
                            );
                    }
                    if (
                        this.reopen &&
                        resume === "synthetic" &&
                        this.info.state === "PASS"
                    ) {
                        this.screen("saved");
                        button("reopen");
                        while (this.running)
                            await new Promise((resolve) =>
                                setTimeout(resolve, 60)
                            );
                    } else button("report");
                    await new Promise((resolve) => setTimeout(resolve, 250));
                    if (
                        this.app.workspace.getActiveFile()?.path !==
                        "Git Lab report.md"
                    )
                        throw Error("report not opened");
                    for (const [root, peer] of Object.entries(peers)) {
                        log(root + " " + JSON.stringify(peer.calls));
                        for (const [i, p] of peer.pushed.entries())
                            io.writeFileSync(
                                dir + "/" + root + "-" + i + ".pack",
                                p
                            );
                    }
                    io.writeFileSync(result, JSON.stringify(this.info));
                } catch (e) {
                    this.debug(e);
                    io.writeFileSync(result, "{}");
                }
            });
        }
        async save(s) {
            log(s);
            return super.save(s);
        }
    };
}
const plugin = join(vault, ".obsidian/plugins/git-sync-lab");
const resume = process.argv[2] || "";
if (resume === "existing") {
    for (const root of ["JS", "Replay", "WASM"]) {
        const folder = join(vault, root, ".git");
        fs.mkdirSync(folder);
        fs.writeFileSync(join(folder, "HEAD"), "do not replace");
    }
}
if (resume === "fault") {
    const path = join(plugin, "main.js");
    const js = fs.readFileSync(path, "utf8");
    const broken = device
        ? js.replaceAll(
              "new Worker(",
              "new (class {constructor(){setTimeout(()=>this.onerror?.(),0)} postMessage(){} terminate(){}})("
          )
        : js.replace(
              /"worker": "[a-zA-Z0-9+/=]+"/,
              '"worker": "' +
                  Buffer.from("throw Error('test failure')").toString(
                      "base64"
                  ) +
                  '"'
          );
    assert.notEqual(broken.length, js.length);
    fs.writeFileSync(path, broken);
}
fs.appendFileSync(
    join(plugin, "main.js"),
    "\n;(" +
        probe.toString() +
        ")(" +
        JSON.stringify({ result, progress, vault, dir, resume }) +
        ");\n"
);
const fd = fs.openSync(join(dir, "app.log"), "w");
const proc = spawn(
    "/Applications/Obsidian.app/Contents/MacOS/Obsidian",
    [
        "--user-data-dir=" + profile,
        "--tag=obsidian-git-lab",
        "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
        "--disable-backgrounding-occluded-windows",
        "--disable-features=MacWebContentsOcclusion",
    ],
    { stdio: ["ignore", fd, fd] }
);
let last = "";
try {
    while (
        !fs.existsSync(result) &&
        proc.exitCode === null &&
        Date.now() - start < 100000
    ) {
        await delay(300);
        if (fs.existsSync(progress)) {
            const line = fs
                .readFileSync(progress, "utf8")
                .trim()
                .split("\n")
                .at(-1);
            if (last !== line) {
                console.log(line);
                last = line;
            }
        }
    }
    if (!fs.existsSync(result))
        throw Error("No result. See " + dir + "/app.log");
    const report = JSON.parse(fs.readFileSync(result, "utf8"));

    console.log(
        fs
            .readFileSync(progress, "utf8")
            .split("\n")
            .filter((x) => x.startsWith("ERROR"))
            .join("\n")
            .slice(0, 2000)
    );
    console.log(report.state, report.errors, report.resumeState, report.setup);
    assert.equal(report.obsidian, app);
    assert.equal(report.kit, device ? "2.3.0" : "1.1.0");
    assert.equal(
        report.state,
        ["fault", "storage", "corrupt", "existing"].includes(resume)
            ? "INCOMPLETE"
            : "PASS"
    );
    const file = fs.readFileSync(join(vault, "Git Lab report.md"), "utf8");
    assert.deepEqual(
        JSON.parse(file.split("~~~json\n")[1].split("\n~~~")[0]),
        report
    );
    assert.doesNotMatch(
        file,
        /\/Users|\.invalid|https?:|@|[0-9a-f]{40}|sensitive-example|\/storage/i
    );
    if (resume === "existing") {
        assert.equal(report.cycles.length, 0);
        assert.equal(report.errors.length, 3);
        assert(report.errors.every((e) => e.code === "fresh-copy-required"));
        for (const root of ["JS", "Replay", "WASM"]) {
            assert.deepEqual(fs.readdirSync(join(vault, root, ".git")), [
                "HEAD",
            ]);
            assert.equal(
                fs.readFileSync(join(vault, root, ".git", "HEAD"), "utf8"),
                "do not replace"
            );
        }
        console.log("PASS pre-existing repositories were left untouched");
    } else if (resume === "corrupt") {
        assert.equal(report.cycles.length, 0);
        assert.equal(report.errors.length, 3);
        assert(
            report.errors.every(
                (e) =>
                    e.operation === "read-back-base-pack" &&
                    e.code === "truncated-base-pack"
            )
        );
        console.log(
            "PASS short reads identified and stopped before running Git"
        );
    } else if (resume === "storage") {
        assert.equal(report.cycles.length, 0);
        assert.equal(report.errors.length, 3);
        assert(
            report.errors.every(
                (e) => e.operation === "verify-branch" && e.code === "denied"
            )
        );
        console.log(
            "PASS denied storage identified, sensitive details excluded"
        );
    } else if (resume === "fault") {
        assert.equal(report.errors.length, 2);
        assert(report.errors.every((e) => e.code === "worker-start"));
        assert.equal(report.cycles.length, 5);
        console.log("PASS partial report after injected worker failure");
    } else {
        if (resume)
            assert.equal(
                report.resumeState,
                resume === "synthetic" ? "PASS" : "NO VISIBILITY EVENT"
            );
        assert.equal(report.cycles.length, 10);
        assert.equal(report.errors.length, 0);
        assert.equal(report.setup.JS.attachmentBytes, 4194304);
        assert.equal(report.setup.WASM.attachmentBytes, 4194304);
        assert(
            ["JS", "WASM", "Replay"].every(
                (k) =>
                    report.setup[k].verifiedFiles === 8 &&
                    report.setup[k].result === "PASS"
            )
        );
        assert(
            [
                "partialStage",
                "rebase",
                "mergeConflict",
                "rebaseConflict",
                "rejectedPush",
                "retry",
            ].every((k) => report[k] === "PASS")
        );
        if (device) {
            if (resume === "synthetic") {
                const reopened = JSON.parse(
                    file.split("~~~json\n")[2].split("\n~~~")[0]
                );
                assert.equal(reopened.state, "PASS");
                assert(reopened.cacheHits >= 3000);
                assert(
                    report.afterReturn.preview && report.afterReturn.pending > 0
                );
                assert(report.afterReturn.duringVerification);
                assert(
                    report.afterReturn.eventRefresh &&
                        report.afterReturn.overlaps > 0
                );
                assert.equal(report.afterReturn.result, "PASS");
                assert(
                    report.cycles
                        .filter(
                            (row) => row.engine === "WASM" && row.case !== "ff"
                        )
                        .every(
                            (row) =>
                                row.journalWrites === 1 && row.stageCommit > 0
                        )
                );
            }
            for (const check of [
                "rename",
                "recovery",
                "concurrentRecovery",
                "incomingCollision",
            ])
                assert.equal(report[check], "PASS");
            assert(report.setup.WASM.reopen.hits >= 3000);
            assert.equal(report.setup.WASM.coldEdits, "PASS");
            assert.equal(report.bulk.result, "PASS");
            assert.equal(report.bulk.checks.length, 7);
            assert.equal(report.bulk.notes, 64);
            assert(report.bulk.reused >= 6);
            assert(report.setup.WASM.secondEditDeferred);
            assert(
                report.setup.WASM.scan.overlaps > 0 &&
                    report.setup.WASM.scan.remaining === 0
            );
            assert(report.setup.WASM.pending >= 2990);
            assert(report.setup.WASM.previewReads < 12);
            assert(
                report.setup.WASM.initialStatusMs > report.setup.WASM.previewMs
            );
        }
        const g = (repo, ...args) =>
            execFileSync("git", ["-C", join(vault, repo), ...args], {
                env: {
                    ...process.env,
                    GIT_CONFIG_GLOBAL: "/dev/null",
                    GIT_CONFIG_NOSYSTEM: "1",
                },
                encoding: "utf8",
            }).trim();
        assert.equal(
            g("JS", "rev-parse", "HEAD^{tree}"),
            g("WASM", "rev-parse", "HEAD^{tree}")
        );
        for (const root of ["JS", "Replay", "WASM"]) {
            g(root, "fsck", "--strict", "--no-dangling");
            assert.equal(g(root, "status", "--porcelain"), "");
            for (let i = 0; i < (root === "Replay" ? 1 : 4); i++) {
                const bytes = fs.readFileSync(
                    join(dir, root + "-" + i + ".pack")
                );
                execFileSync(
                    "git",
                    [
                        "-C",
                        join(vault, root),
                        "index-pack",
                        "--stdin",
                        "--fix-thin",
                        "--strict",
                    ],
                    { input: bytes }
                );
            }
        }
        console.log(
            "PASS exported report, 10 cycles, 9 push packs, matching trees and 3 clean repositories"
        );
    }
} finally {
    if (proc.exitCode === null) {
        proc.kill("SIGTERM");
        await Promise.race([once(proc, "exit"), delay(2000)]);
        if (proc.exitCode === null && proc.signalCode === null)
            proc.kill("SIGKILL");
    }

    fs.closeSync(fd);
}
