import { Plugin, Modal, Notice, apiVersion } from "obsidian";
import {
    cases,
    Checks,
    CheckError,
    check,
    fixture,
    provision,
} from "./checks.mjs";

const report = "Git Live report.md";
const title = "# Git Live report\n\n";
const marker = ".obsidian/git-live.json";
const key = "git-live-checks:prepared:2.5";
const help =
    "In Git → Identity, select or create a device secret under Git server password or access token. Use a fine-grained token limited to this test repository with Contents read and write. Return here via the command palette → Git Live → Run live checks.";
const hints = {
    "wait-for-indexing": "Wait until all 9,000 sample notes are indexed.",
    "select-git-secret": "Select your device secret before running checks.",
    "git-already-enabled":
        "Turn off Git in Community plugins, leaving Git Live enabled, then prepare again.",
    "dirty-worktree":
        "Extra or changed files detected. Keep the report and do not retry manually.",
    login: "Check the Git secret, token expiration and access to this repository.",
    "wasm-not-active":
        "Enable Git and Experimental libgit2 (WASM) in Git → Advanced, then reopen this vault.",
    "upstream-moved":
        "The fixture changed or has already been used. Send the report.",
    "public-refs": "Could not read the public Git refs. Check your connection.",
    "push-not-confirmed":
        "The remote may already have the commit. Do not retry the push.",
    "existing-repository":
        "Use a fresh extraction. Existing files are left untouched.",
};
function errorCode(e) {
    if (e instanceof CheckError) return e.message;
    const message = String(e);
    if (/authentication failed|HTTP 40[13]/i.test(message)) return "login";
    if (/timed out|timeout/i.test(message)) return "timeout";
    if (/network|connection|fetch failed|offline|HTTP [45]/i.test(message))
        return "network";
    if (/rejected|not confirmed/i.test(message)) return "push-unconfirmed";
    if (/concurrent|during sync|locked/i.test(message))
        return "repository-changed";
    return "operation-error";
}

export default class LiveChecks extends Plugin {
    async onload() {
        this.a = this.app.vault.adapter;
        this.running = false;
        this.stopped = false;
        this.addCommand({
            id: "run",
            name: "Run live checks",
            callback: () => void this.show(),
        });
        this.addCommand({
            id: "report",
            name: "Open report",
            callback: () => void this.openReport(),
        });
        this.app.workspace.onLayoutReady(() => void this.show());
    }
    onunload() {
        this.stopped = true;
        this.modal?.close();
        this.notice?.hide();
    }
    async safe() {
        check(
            !this.stopped &&
                (await this.a.read(marker)) === fixture.refs["live-base"] &&
                !(await this.a.exists(".git")),
            "wrong-vault"
        );
    }
    async show() {
        if (this.running) return;
        try {
            await this.safe();
            if (!this.app.loadLocalStorage(key)) return this.panel("prepare");
            if (await this.a.exists(report)) {
                const state = await this.a.read(report);
                if (
                    state.startsWith(title + "**PASS**") &&
                    !state.includes("## Reopen")
                )
                    return this.panel("reopen");
                if (!state.startsWith(title + "**RETRY**"))
                    return this.panel("saved");
            }
            this.panel("run");
        } catch {
            new Notice("Git Live requires the dedicated test vault.");
        }
    }
    panel(kind, note = "") {
        if (this.stopped) return;
        this.modal?.close();
        const modal = (this.modal = new Modal(this.app));
        modal.setTitle("Git Live · 2.5");
        const box = modal.contentEl;
        const text = (s) => box.createEl("p", { text: s });
        const button = (id, label, fn, primary = false) => {
            const b = box.createEl("button", {
                text: label,
                cls: primary ? "mod-cta" : "",
            });
            b.dataset.live = id;
            b.style.margin = "4px 8px 4px 0";
            b.onclick = () => {
                modal.close();
                void fn();
            };
        };
        if (note) text(note);
        if (kind === "prepare") {
            text(
                "This disposable vault contains the experimental Git plugin and three sets of 3,000 sample notes. Wait for indexing. Prepare creates three local repositories and turns on WASM here. No network requests are made during preparation."
            );
            button(
                "prepare",
                "Prepare vault",
                () => this.start("prepare"),
                true
            );
        } else if (kind === "run") {
            text(help);
            text(
                "The test fetches public branches and pushes generated commits to " +
                    fixture.url +
                    " on live-wasm and live-js. Commit times and time zone offsets will be public. Leave this app in the foreground and all three sample folders untouched."
            );
            button("settings", "Open Git settings", () => {
                this.app.setting.open();
                this.app.setting.openTabById?.("obsidian-git");
            });
            button("run", "Run live checks", () => this.start("run"), true);
        } else if (kind === "reopen") {
            text(
                "Both public pushes were verified. Close Obsidian completely and reopen this vault before the final check. It reads the remote and scans the local files."
            );
            if (!this.justRan)
                button(
                    "reopen",
                    "Check reopen",
                    () => this.start("reopen"),
                    true
                );
        } else {
            text(
                "Send the entire Git Live report.md, even after a failure. The report stays outside the Git repository."
            );
        }
        if (kind !== "prepare")
            button("report", "Open report", () => this.openReport());
        button("close", "Close", () => {});
        modal.open();
    }
    async openReport() {
        const file = this.app.vault.getFileByPath(report);
        if (file) await this.app.workspace.getLeaf(false).openFile(file);
        else new Notice("No report yet. Use Git Live → Run live checks.");
    }
    async setup() {
        const registry = this.app.plugins;
        check(!registry.getPlugin("obsidian-git"), "git-already-enabled");
        await provision(this.app.vault);
        this.app.saveLocalStorage("obsidian-git:wasm", "true");
        this.app.saveLocalStorage(
            "obsidian-git:username",
            fixture.url.split("/")[3]
        );
        this.app.saveLocalStorage(key, true);
        await registry.enablePluginAndSave("obsidian-git");
    }
    async save(state, code) {
        const { vault } = this.app;
        const d = this.data;
        d.state = state;
        if (code) d.error = code;
        const body =
            "**" +
            state +
            "** · " +
            d.phase +
            "\n\n" +
            (d.publication
                ? Object.entries(d.publication)
                      .map(([name, value]) => "- " + name + " · " + value)
                      .join("\n") + "\n\n"
                : "") +
            d.steps
                .map((s) => "- " + s.name + " · " + s.ms + " ms")
                .join("\n") +
            "\n\n~~~json\n" +
            JSON.stringify(d, null, 2) +
            "\n~~~\n";
        const value = this.prefix + body;
        if (this.previous !== null) {
            const file = vault.getFileByPath(report);
            check(
                file && (await this.a.read(report)) === this.previous,
                "report-changed"
            );
            await vault.modify(file, value);
        } else {
            check(!(await this.a.exists(report)), "existing-report");
            await vault.create(report, value);
        }
        this.previous = value;
    }
    async step(name, fn) {
        await this.safe();
        this.data.phase = name;
        this.notice.setMessage("Git Live · " + name);
        await this.save("RUNNING");
        const manager = this.app.plugins.getPlugin("obsidian-git")?.gitManager;
        const before = manager?.metrics;
        const start = performance.now();
        const value = await fn();
        const ms = Math.round((performance.now() - start) * 10) / 10;
        const after = manager?.metrics;
        const row = { name, ms };
        if (before && after && after.reads > before.reads) {
            row.reads = after.reads - before.reads;
            row.readMs = Math.round((after.readMs - before.readMs) * 10) / 10;
            row.hashMs = Math.round((after.hashMs - before.hashMs) * 10) / 10;
        }
        this.data.steps.push(row);
        return value;
    }
    async compare(git, reopen) {
        const targets = cases.filter((spec) => !spec.replay);
        const tips = {};
        if (!reopen) {
            this.data.candidates = tips;
            this.data.publication = Object.fromEntries(
                targets.map((s) => [s.branch, "not started"])
            );
        }
        const metrics = (this.data.metrics = {});
        const activate = async (spec) => {
            git.unloadPlugin();
            git.settings.basePath = spec.folder;
            git.localStorage.setWasmEnabled(spec.wasm);
            await git.init({ fromReload: true });
            check(git.gitReady, "manager-startup");
        };
        const run = async (spec, operation) => {
            const step = (name, fn) => this.step(spec.name + " · " + name, fn);
            await step(
                operation === "run"
                    ? "Manager startup"
                    : operation + " startup",
                () => activate(spec)
            );
            const checks = new Checks(git, spec, step);
            const result = await new Promise((resolve) =>
                git.promiseQueue.addTask(async () => {
                    try {
                        if (operation === "run") {
                            const tip = await checks.run();
                            if (!spec.replay) tips[spec.name] = tip;
                        } else if (operation === "publish")
                            await checks.publish(
                                tips[spec.name],
                                this.data.publication
                            );
                        else await checks.reopen();
                        return { ok: true };
                    } catch (error) {
                        return { error };
                    }
                }, resolve)
            );
            if (!result?.ok)
                throw result?.error ?? new CheckError("queue-error");
            if (spec.wasm) {
                const {
                    reads,
                    readMs,
                    hashMs,
                    statusHits,
                    remaining,
                    journalWrites,
                    capacity,
                } = git.gitManager.metrics;
                metrics[spec.name + " " + operation] = {
                    reads,
                    readMs,
                    hashMs,
                    statusHits,
                    remaining,
                    journalWrites,
                    capacity,
                };
            }
        };
        const original = git.settings.basePath;
        const wasm = git.localStorage.getWasmEnabled();
        check(original === cases[0].folder && wasm, "unexpected-settings");
        try {
            if (reopen) {
                for (const spec of targets) await run(spec, "reopen");
            } else {
                // Verify both candidate histories and the isolated replay
                // before either backend is allowed to push.
                for (const spec of cases) await run(spec, "run");
                for (const spec of targets) await run(spec, "publish");
            }
        } finally {
            if (!this.stopped && git.settings.basePath !== original)
                await activate(cases[0]);
        }
    }
    async start(kind) {
        if (this.running) return;
        this.running = true;
        this.notice = new Notice("Git Live · Preparing", 0);
        let writing = false;
        try {
            await this.safe();
            if (kind === "prepare") {
                if (!(await this.a.exists(report))) {
                    this.previous = null;
                    this.prefix = title;
                    this.data = {
                        version: "2.5",
                        obsidian: apiVersion,
                        phase: "Vault preparation",
                        steps: [],
                    };
                    writing = true;
                }
                await this.setup();
                writing = false;
                this.panel(
                    "run",
                    "Prepared. The test switches engines automatically. Automatic sync is off."
                );
                return;
            }
            const reopen = kind === "reopen";
            const saved = (await this.a.exists(report))
                ? await this.a.read(report)
                : null;
            check(
                reopen
                    ? saved?.startsWith(title + "**PASS**") &&
                          !saved.includes("## Reopen")
                    : !saved || saved.startsWith(title + "**RETRY**"),
                "existing-report"
            );
            this.previous = saved;
            this.prefix = reopen ? saved + "\n## Reopen\n\n" : title;
            this.data = {
                version: "2.5",
                obsidian: apiVersion,
                phase: "Git startup",
                steps: [],
            };
            writing = true;
            const git = this.app.plugins.getPlugin("obsidian-git");
            check(git && (await git.isAllInitialized()), "wasm-not-active");
            await this.compare(git, reopen);
            await this.save("PASS");
            this.justRan = true;
            this.panel(
                reopen ? "saved" : "reopen",
                reopen ? "Reopen check passed." : "All live checks passed."
            );
        } catch (e) {
            const code = errorCode(e);
            const retry =
                kind === "run" &&
                [
                    "Git startup",
                    "WASM · Preflight",
                    "WASM · Initial status",
                    "WASM · Fetch",
                ].includes(this.data?.phase);
            let detail =
                hints[code] ?? "Keep the report and send it for diagnosis.";
            if (
                Object.values(this.data?.publication ?? {}).some(
                    (v) => v !== "not started"
                )
            )
                detail =
                    "One or both branches may have changed. Send the report. Do not retry the push.";
            if (
                writing &&
                !(
                    kind === "prepare" &&
                    ["wait-for-indexing", "git-already-enabled"].includes(code)
                )
            ) {
                try {
                    await this.save(retry ? "RETRY" : "STOPPED", code);
                } catch {
                    detail += " Report could not be updated.";
                }
            }
            this.panel(
                kind === "prepare" &&
                    ["wait-for-indexing", "git-already-enabled"].includes(code)
                    ? "prepare"
                    : retry
                      ? "run"
                      : "saved",
                "Stopped · " + code + ". " + detail
            );
        } finally {
            this.running = false;
            this.notice.hide();
        }
    }
}
