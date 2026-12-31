import { Notice } from "obsidian";
import type ObsidianGit from "../../main";
import { createAutoCommitPathSelector } from "../../autoCommitGlobs";
import { GitOperation, type PullResult, type PushResult } from "../../types";
import { IsomorphicGit } from "../isomorphicGit";
import { Bridge, IntegrationConflict } from "./bridge";
import { Repository } from "./repository";
import { Worktree } from "./worktree";
import { Journal, rootPrefix } from "./storage";

export async function mobileManager(plugin: ObsidianGit) {
    const settings = plugin.localStorage;
    const base = plugin.settings.basePath;
    const enabled = settings.getWasmEnabled();
    if (!enabled && typeof globalThis.indexedDB?.databases === "function") {
        // A fresh JavaScript-only installation has no journal to recover.
        const databases = await indexedDB.databases();
        if (!databases.some((db) => db.name === "obsidian-git-wasm-v1"))
            return new IsomorphicGit(plugin);
    }
    if (!plugin.settings.gitDir && typeof indexedDB !== "undefined") {
        // Recover even when the user has selected JavaScript since the crash.
        // Checking the store is read-only unless this vault has a pending write.
        const journal = new Journal(plugin.app, rootPrefix(base));
        await journal.recover();
        if (enabled && Bridge.available()) return new WasmGit(plugin);
    }
    if (enabled)
        new Notice(
            "libgit2 unavailable with this configuration. Using JavaScript."
        );
    return new IsomorphicGit(plugin);
}

export class WasmGit extends IsomorphicGit {
    private repo: Repository = new Repository(this);
    private tree: Worktree = new Worktree(this.app, this.repo);
    private tail = Promise.resolve();
    private closed = false;
    private onEdit(path: string, structural = false) {
        if (!path.startsWith(this.repo.root)) return;
        this.tree.dirty(path, structural);
        if (this.tree.remaining && !document.hidden)
            this.app.workspace.trigger("obsidian-git:refresh");
    }
    private events = [
        this.app.vault.on("modify", (f) => this.onEdit(f.path)),
        this.app.vault.on("delete", (f) => this.onEdit(f.path, true)),
        this.app.vault.on("create", (f) => this.onEdit(f.path, true)),
        this.app.vault.on("rename", (f, old) => {
            this.onEdit(old, true);
            this.onEdit(f.path, true);
        }),
    ];
    private verifyTimer?: number;
    private stopVerification() {
        window.clearTimeout(this.verifyTimer);
        this.verifyTimer = undefined;
    }
    private resume = () => {
        this.stopVerification();
        if (document.hidden) this.tree.flush();
        else {
            this.tree.audit();
            this.app.workspace.trigger("obsidian-git:refresh");
            this.scheduleVerification();
        }
    };
    private scheduleVerification() {
        if (
            this.closed ||
            document.hidden ||
            !this.tree.remaining ||
            !this.repo.capacity ||
            this.verifyTimer !== undefined
        )
            return;
        const tree = this.tree;
        this.verifyTimer = window.setTimeout(() => {
            this.verifyTimer = undefined;
            void this.serial(async () => {
                if (
                    document.hidden ||
                    tree !== this.tree ||
                    !tree.remaining ||
                    !this.repo.capacity
                )
                    return;
                const changed = await tree.verifyNext();
                if (this.closed || tree !== this.tree) return;
                if (changed && tree.remaining)
                    this.app.workspace.trigger("obsidian-git:refresh");
                this.scheduleVerification();
            }, true).catch((error) => {
                if (!this.closed)
                    this.plugin.displayError(
                        Error(
                            "Verification paused. Refresh Git status to retry. " +
                                String(error)
                        )
                    );
            });
        }, 0);
    }
    constructor(plugin: ObsidianGit) {
        super(plugin);
        document.addEventListener("visibilitychange", this.resume);
    }
    get metrics() {
        return {
            profile: this.tree.profile.slice(),
            hits: this.tree.hits,
            statusHits: this.repo.statusHits,
            reads: this.tree.reads,
            readMs: Math.round(this.tree.readMs * 10) / 10,
            hashMs: Math.round(this.tree.hashMs * 10) / 10,
            overlaps: this.tree.overlaps,
            remaining: this.tree.remaining,
            journalWrites: this.repo.journal.writes,
            lastWrite: this.repo.journal.lastWrite,
            capacity: this.repo.capacity,
        };
    }
    override unload() {
        this.closed = true;
        this.stopVerification();
        document.removeEventListener("visibilitychange", this.resume);
        for (const event of this.events) this.app.vault.offref(event);
        this.tree.dispose();
        this.repo.dispose();
    }
    override async checkRequirements() {
        if (this.repo.journal.pending) await this.repo.journal.recover();
        return super.checkRequirements();
    }
    override async updateBasePath() {
        await this.serial(async () => {
            const replacement = new Repository(this);
            await replacement.journal.recover();
            this.stopVerification();
            this.tree.dispose();
            this.repo.dispose();
            this.repo = replacement;
            this.tree = new Worktree(this.app, this.repo);
        });
    }
    private serial<T>(fn: () => Promise<T>, checking = false) {
        const task = this.tail.then(async () => {
            if (this.closed) throw Error("Git manager unloaded");
            if (this.repo.journal.pending)
                throw Error("Restart Obsidian to finish an interrupted write.");
            const pending = this.tree.remaining;
            try {
                const result = await fn();
                if (pending && !this.tree.remaining && !this.closed)
                    this.app.workspace.trigger("obsidian-git:refresh");
                return result;
            } catch (error) {
                // Capture resume work before audit() schedules a new pass.
                const resume = pending || this.tree.remaining;
                this.repo.close();
                // Only an explicit pre-write conflict can reuse verified files.
                // Keep pending verification, edit events and the audit deadline.
                if (
                    error instanceof IntegrationConflict &&
                    !this.repo.journal.pending
                )
                    this.tree.invalidateListing();
                else this.tree.audit();
                if (this.repo.journal.pending) this.plugin.gitReady = false;
                // A failed command destroyed the worker. Let the visible view
                // restart it once. A failed verification awaits manual retry.
                else if (
                    resume &&
                    !checking &&
                    !this.closed &&
                    !document.hidden
                )
                    this.app.workspace.trigger("obsidian-git:refresh");
                throw error;
            }
        });
        this.tail = task.then(
            () => {},
            () => {}
        );
        return task;
    }
    audit() {
        return this.serial(() => {
            this.tree.audit();
            return this.tree.status();
        }, true);
    }
    override status(opts?: { path?: string; allowPending?: boolean }) {
        return this.serial(async () => {
            const result = await this.tree.status(
                opts?.path,
                opts?.allowPending
            );
            if (result.verifying) this.scheduleVerification();
            return result;
        }, true);
    }
    override stage(path: string, relative: boolean) {
        return this.serial(() =>
            this.tree.stage([this.getRelativeRepoPath(path, relative)])
        );
    }
    private async stageInput({
        dir,
        status,
        unstagedFiles,
        selection,
    }: Parameters<IsomorphicGit["stageAll"]>[0]) {
        if (status?.verifying)
            throw Error(
                "Verification still in progress. Refresh before staging."
            );
        const rows =
            unstagedFiles ??
            status?.changed ??
            (await this.tree.status(dir)).changed;
        const selected = selection
            ? createAutoCommitPathSelector(selection)
            : () => true;
        return this.tree.stageInput(
            rows.map((row) => row.path).filter((path) => selected(path)),
            new Set(
                rows
                    .filter((row) => row.workingDir === "D")
                    .map((row) => row.path)
            )
        );
    }
    override stageAll(options: Parameters<IsomorphicGit["stageAll"]>[0]) {
        return this.serial(async () => {
            const input = await this.stageInput(options);
            if (input) await this.repo.execute("stage", input);
        });
    }
    override commitAll(options: Parameters<IsomorphicGit["commitAll"]>[0]) {
        // Templates that inspect the staged index need a published staging step.
        if (
            options.amend ||
            options.status?.staged.length ||
            this.plugin.settings.listChangedFilesInMessageBody ||
            /{{(?:files|numFiles)}}/.test(options.message)
        )
            return super.commitAll(options);
        return this.commitIndex(options.message, options);
    }
    override commit({
        message,
        amend,
    }: Parameters<IsomorphicGit["commit"]>[0]) {
        if (amend) return this.serial(() => super.commit({ message, amend }));
        return this.commitIndex(message);
    }
    private commitIndex(
        template: string,
        stage?: Parameters<IsomorphicGit["stageAll"]>[0]
    ) {
        return this.withGitOperation(GitOperation.commit, async () => {
            const message = await this.formatCommitMessage(template);
            const result = await this.serial(async () => {
                const input = stage ? await this.stageInput(stage) : undefined;
                return this.repo.execute("commit", { ...input, message });
            });
            this.app.workspace.trigger("obsidian-git:refs-changed");
            return result.code;
        });
    }
    override async fetch(remote?: string) {
        await this.serial(() => this.repo.execute("fetch", { remote }));
        this.app.workspace.trigger("obsidian-git:refs-changed");
    }
    override async pull(): Promise<PullResult> {
        return this.withGitOperation(
            GitOperation.pull,
            async (): Promise<PullResult> => {
                if (!(await this.branchInfo()).tracking)
                    return { status: "skipped", reason: "no-upstream" };
                if (this.plugin.settings.mergeStrategy !== "none")
                    throw Error("WASM requires the default conflict strategy");
                const rebase = this.plugin.localStorage.getWasmRebase();
                const { code, preimages, updates } = await this.serial(() =>
                    this.repo.execute("pull", { rebase })
                );
                this.app.workspace.trigger("obsidian-git:refs-changed");
                if (code === 0) return { status: "up-to-date" };
                for (const [path, before] of preimages)
                    this.tree.dirty(
                        this.repo.root + path,
                        before === null || updates.get(path) === null
                    );
                return {
                    status: "updated",
                    outsideVault: 0,
                    files: [...preimages.keys()].map((path) => ({
                        path,
                        vaultPath: this.getRelativeVaultPath(path),
                        index: "P",
                        workingDir: "P",
                    })),
                };
            }
        );
    }
    override async push(): Promise<PushResult> {
        return this.withGitOperation(
            GitOperation.push,
            async (): Promise<PushResult> => {
                if (!(await this.branchInfo()).tracking)
                    return { status: "skipped", reason: "no-upstream" };
                const { code, pushed } = await this.serial(() =>
                    this.repo.execute("push")
                );
                this.app.workspace.trigger("obsidian-git:refs-changed");
                return pushed
                    ? { status: "pushed", files: code }
                    : { status: "up-to-date" };
            }
        );
    }
}
