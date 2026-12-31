import { readCommit } from "isomorphic-git";
import { requestUrl } from "obsidian";

// Embedded by package.mjs. The URL, refs and acceptable trees never come
// from the network, the public repository, notes or the report.
export const fixture = LIVE_FIXTURE;
const f = fixture;
export const cases = [
    { name: "WASM", folder: "TestRepo", branch: "live-wasm", wasm: true },
    { name: "JS", folder: "JsRepo", branch: "live-js", wasm: false },
    {
        name: "Replay",
        folder: "Replay",
        branch: "live-replay",
        wasm: true,
        replay: true,
    },
];
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const check = (ok, code) => {
    if (!ok) throw new CheckError(code);
};
export class CheckError extends Error {}
export function bytes(encoded) {
    return Uint8Array.from(atob(encoded), (ch) => ch.charCodeAt(0)).buffer;
}
async function sha256(data) {
    const hash = await crypto.subtle.digest("SHA-256", data);
    return Array.from(new Uint8Array(hash), (x) =>
        x.toString(16).padStart(2, "0")
    ).join("");
}

export async function provision(vault) {
    // Check indexing and freshness of every copy before creating any Git data.
    for (const { folder } of cases) await preflight(vault, folder + "/");
    for (const spec of cases) await seed(vault.adapter, spec);
}
async function preflight(vault, root) {
    const a = vault.adapter;
    check(!(await a.exists(".git")), "wrong-vault");
    check(
        vault.getMarkdownFiles().filter((file) => file.path.startsWith(root))
            .length === 3000,
        "wait-for-indexing"
    );
    check((await a.read(root + "Shared.md")) === f.shared, "changed-sample");
    for (const name of [".git", ".gitignore", "Media"])
        check(!(await a.exists(root + name)), "existing-repository");
}
async function seed(a, { folder, branch }) {
    const root = folder + "/";
    const large = new Uint8Array(4 * 1024 * 1024);
    for (let i = 0; i < large.length; i++) large[i] = i & 255;
    const files = Object.entries(f.seed).map(([name, value]) => {
        let data = bytes(value);
        if (name === ".git/config" || name === ".git/HEAD") {
            const text = new TextDecoder()
                .decode(data)
                .replaceAll("live-phone", branch);
            data = new TextEncoder().encode(text).buffer;
        }
        return [name.replace("live-phone", branch), data];
    });
    files.push(
        ["Media/large.bin", large.buffer],
        ["Media/peer.bin", new Uint8Array([0, 1, 2, 255]).buffer]
    );
    for (const [name, data] of files) {
        const path = root + name;
        const parts = path.split("/");
        for (let i = 2; i < parts.length; i++) {
            const parent = parts.slice(0, i).join("/");
            if (!(await a.exists(parent))) await a.mkdir(parent);
        }
        check(!(await a.exists(path)), "existing-file");
        await a.writeBinary(path, data);
        check(
            (await sha256(await a.readBinary(path))) === (await sha256(data)),
            "short-write"
        );
    }
}

// Read public Git advertisements independently of local tracking refs. This
// check never reads the plugin's secret or sends an Authorization header.
async function advertised() {
    const response = await requestUrl({
        url: f.url + "/info/refs?service=git-upload-pack",
        method: "GET",
        headers: {
            Accept: "application/x-git-upload-pack-advertisement",
            "Cache-Control": "no-cache",
        },
        throw: false,
    });
    check(response.status === 200, "public-refs");
    const refs = new Map();
    for (const line of response.text.split("\n")) {
        const match = /([0-9a-f]{40}) refs\/heads\/(live-[a-z]+)(?:\0|$)/.exec(
            line
        );
        if (match) refs.set(match[2], match[1]);
    }
    return refs;
}

export class Checks {
    constructor(git, spec, step) {
        this.spec = spec;
        this.root = spec.folder + "/";
        this.git = git;
        this.m = git.gitManager;
        this.v = git.app.vault;
        this.a = this.v.adapter;
        this.step = step;
        // The standard JS client can honor proxy and push URL overrides.
        // Pin every request from this disposable manager to the test remote.
        if (!spec.wasm) {
            const repo = this.m.getRepo.bind(this.m);
            const allowed = new Set(
                ["git-upload-pack", "git-receive-pack"].flatMap((service) => [
                    f.url + "/" + service,
                    f.url + "/info/refs?service=" + service,
                ])
            );
            this.m.getRepo = () => {
                const result = repo();
                const request = result.http.request;
                result.http.request = (options) => {
                    check(allowed.has(options.url), "wrong-target");
                    return request(options);
                };
                // A failed login ends this trial without a credential prompt
                // in the middle of a measured operation.
                result.onAuthFailure = async () => ({ cancel: true });
                return result;
            };
        }
    }
    async scope(branch) {
        const p = this.git,
            m = this.m;
        check(
            p.gitReady &&
                m === p.gitManager &&
                (typeof m.audit === "function") === this.spec.wasm &&
                !!m.metrics === this.spec.wasm,
            "wrong-backend"
        );
        check(
            p.settings.basePath === this.spec.folder &&
                !p.settings.gitDir &&
                !p.settings.autoPullOnBoot &&
                !p.settings.autoPullInterval &&
                !p.settings.autoPushInterval &&
                !p.settings.autoSaveInterval &&
                !p.settings.autoBackupAfterFileChange,
            "unexpected-settings"
        );
        const info = await m.branchInfo();
        check(
            info.current === this.spec.branch &&
                info.remote === "origin" &&
                info.tracking === "origin/" + branch &&
                (await m.getRemoteUrl("origin")) === f.url &&
                !(await m.getConfig("remote.origin.pushurl")) &&
                !(await m.getConfig("http.corsProxy")),
            "wrong-target"
        );
        check(
            (await m.getConfig("user.name")) === "Git Live Phone" &&
                (await m.getConfig("user.email")) === "phone@example.invalid",
            "test-author-changed"
        );
    }
    async select(branch) {
        check(Object.hasOwn(f.refs, branch), "unknown-branch");
        await this.m.setConfig(
            "branch." + this.spec.branch + ".merge",
            "refs/heads/" + branch
        );
        await this.scope(branch);
        await this.m.fetch();
        check(
            (await this.m.resolveRef("refs/remotes/origin/" + branch)) ===
                f.refs[branch],
            "upstream-moved"
        );
    }
    async head() {
        return this.m.resolveRef("HEAD");
    }
    async clean(audit = false) {
        const s =
            audit && this.spec.wasm
                ? await this.m.audit()
                : await this.m.status();
        check(
            !s.verifying && !s.all.length && !s.conflicted.length,
            "dirty-worktree"
        );
    }
    async commitAt(oid, tree, message) {
        const m = this.m;
        const { commit: c } = await m.wrapFS(
            readCommit({ ...m.getRepo(), oid })
        );
        check(
            c.tree === tree && c.message.trim() === message,
            "unexpected-commit"
        );
        for (const sig of [c.author, c.committer]) {
            check(
                sig.name === "Git Live Phone" &&
                    sig.email === "phone@example.invalid",
                "unexpected-author"
            );
        }
        return c.parent;
    }
    async chain(tip, kind, parent) {
        const last = await this.commitAt(
            tip,
            f.trees[kind + "2"],
            "Phone edit two"
        );
        check(last.length === 1, "second-parent");
        const first = await this.commitAt(
            last[0],
            f.trees[kind + "1"],
            "Phone edit one"
        );
        check(first.length === 1 && first[0] === parent, "first-parent");
    }
    async merged(tip) {
        const parents = await this.commitAt(
            tip,
            f.trees.merge2,
            this.spec.wasm
                ? "Merge upstream"
                : "Merge branch 'origin/" +
                      this.spec.branch +
                      "' into " +
                      this.spec.branch
        );
        check(
            parents.length === 2 && parents[1] === f.refs[this.spec.branch],
            "merge-parents"
        );
        await this.chain(parents[0], "local", f.refs["live-ff"]);
        check(
            (await this.a.read(this.root + "Shared.md")) === f.merged,
            "merged-note"
        );
        check(
            (await this.a.read(this.root + "Peer.md")) ===
                "Clean upstream for linear rebase\n",
            "peer-note"
        );
        check(
            (await sha256(
                await this.a.readBinary(this.root + "Media/phone.bin")
            )) === (await sha256(bytes(f.binary))),
            "phone-binary"
        );
    }
    async publishCheck(tip) {
        for (const ms of [0, 1500, 3500, 7000]) {
            if (ms) await wait(ms);
            if ((await advertised()).get(this.spec.branch) === tip) return;
        }
        throw new CheckError("push-not-confirmed");
    }
    async edit(second) {
        const file = this.v.getFileByPath(this.root + "Shared.md");
        check(
            file &&
                (await this.a.read(file.path)) ===
                    (second ? f.first : f.shared),
            "sample-edited"
        );
        await this.v.modify(file, second ? f.second : f.first);
        const names = ["Shared.md"];
        if (!second) {
            const path = "Media/phone.bin";
            check(
                !(await this.a.exists(this.root + path)),
                "existing-attachment"
            );
            await this.v.createBinary(this.root + path, bytes(f.binary));
            names.push(path);
        }
        const label = second ? "Note" : "Note and binary";
        const s = await this.step(label + " status", () => this.m.status());
        check(
            !s.verifying &&
                !s.staged.length &&
                s.changed.length === names.length &&
                names.every((path) =>
                    s.changed.some((row) => row.path === path)
                ),
            "unexpected-selection"
        );
        await this.step(label + " stage", () => this.m.stageAll({ status: s }));
        const count = await this.step(label + " commit", () =>
            this.m.commit({
                message: second ? "Phone edit two" : "Phone edit one",
            })
        );
        check(count === names.length, "commit-count");
        await this.clean();
    }
    async run() {
        const { m, git, step } = this;
        await step("Preflight", async () => {
            await this.scope("live-ff");
            check(git.settings.gitServerPasswordSecret, "select-git-secret");
            check(
                (await this.head()) === f.refs["live-base"],
                "fresh-copy-required"
            );
            const refs = await advertised();
            for (const [name, id] of Object.entries(f.refs))
                check(refs.get(name) === id, "upstream-moved");
        });
        await step("Initial status", () => this.clean(true));
        await step("Warm status", () => this.clean());
        await step("Fetch", async () => {
            await m.fetch();
            check(
                (await m.resolveRef("refs/remotes/origin/live-ff")) ===
                    f.refs["live-ff"],
                "fetch-tip"
            );
        });
        await step("Fast-forward pull", async () => {
            check(
                (await m.pull()).status === "updated" &&
                    (await this.head()) === f.refs["live-ff"],
                "ff-tip"
            );
        });
        await step("Verify incoming files", async () => {
            check(
                !(await this.a.exists(this.root + "Old.md")) &&
                    !(await this.a.exists(this.root + "Remove.md")) &&
                    (await this.a.read(this.root + "Moved.md")) ===
                        "Rename me\n" &&
                    (await this.a.read(this.root + "Incoming.md")) ===
                        "New on the peer\n",
                "incoming-files"
            );
            check(
                (await sha256(
                    await this.a.readBinary(this.root + "Media/peer.bin")
                )) === f.incoming,
                "incoming-binary"
            );
            await this.clean();
        });
        const old = git.localStorage.getWasmRebase();
        try {
            await this.edit(false);
            await this.edit(true);
            const before = await this.head();
            await this.chain(before, "local", f.refs["live-ff"]);
            if (this.spec.replay) {
                await this.replay(before);
                return;
            }
            git.localStorage.setWasmRebase(false);
            await step("Fetch merge target", () =>
                this.select(this.spec.branch)
            );
            await step("Same-note merge pull", async () => {
                check((await m.pull()).status === "updated", "merge");
            });
            const tip = await this.head();
            await step("Verify merge", async () => {
                await this.merged(tip);
                await this.clean();
            });
            return tip;
        } finally {
            git.localStorage.setWasmRebase(old);
        }
    }
    async replay(before) {
        const { m, git, step } = this;
        await step("Conflicts preserve local changes", async () => {
            await this.select("live-conflict");
            for (const rebase of [false, true]) {
                git.localStorage.setWasmRebase(rebase);
                let stopped = false;
                try {
                    await m.pull();
                } catch (e) {
                    if (!String(e).includes("Integration conflict")) throw e;
                    stopped = true;
                }
                check(
                    stopped &&
                        (await this.head()) === before &&
                        (await this.a.read(this.root + "Shared.md")) ===
                            f.second,
                    "conflict-overwrite"
                );
                await this.clean();
            }
        });
        await step("Linear rebase and backup", async () => {
            await this.select("live-rebase");
            git.localStorage.setWasmRebase(true);
            check((await m.pull()).status === "updated", "rebase");
            await this.chain(
                await this.head(),
                "replay",
                f.refs["live-rebase"]
            );
            check(
                (
                    await this.a.read(
                        this.root + ".git/refs/obsidian-backup/" + before
                    )
                ).trim() === before,
                "backup"
            );
            await this.clean();
        });
        await step("Interrupted write recovery", () => this.recovery());
    }
    // Exercise the real durable journal in the third, local-only checkout.
    // Interrupt only a generated file. Nothing here can be pushed.
    async recovery() {
        const journal = this.m.repo.journal;
        const path = "Recovery.md",
            full = this.root + path;
        check(
            this.spec.replay && !(await this.a.exists(full)),
            "recovery-path"
        );
        const original = this.a.writeBinary;
        let interrupted = false;
        try {
            this.a.writeBinary = async function (p, ...args) {
                if (p === full) {
                    interrupted = true;
                    throw Error("test interruption");
                }
                return original.call(this, p, ...args);
            };
            await journal.commit({
                guards: [],
                changes: [
                    {
                        path,
                        before: null,
                        after: new TextEncoder().encode("test recovery\n")
                            .buffer,
                    },
                ],
            });
        } catch (e) {
            if (!interrupted) throw e;
        } finally {
            this.a.writeBinary = original;
        }
        check(interrupted && journal.pending, "missing-journal");
        await journal.recover();
        check(
            !journal.pending && (await this.a.read(full)) === "test recovery\n",
            "recovery"
        );
    }
    async publish(tip, publication) {
        const { m, step } = this;
        const phone = this.spec.branch;
        check(
            !this.spec.replay && ["live-js", "live-wasm"].includes(phone),
            "wrong-target"
        );
        await step("Check outgoing trees", async () => {
            await this.scope(phone);
            await this.merged(tip);
            check(
                (await advertised()).get(this.spec.branch) ===
                    f.refs[this.spec.branch],
                "upstream-moved"
            );
        });
        check((await this.head()) === tip, "branch-changed");
        await this.scope(phone);
        publication[phone] = "unconfirmed";
        await step("Push", async () => {
            check((await m.push()).status === "pushed", "push-status");
        });
        await step("Read back public branch", async () => {
            await this.publishCheck(tip);
            publication[phone] = "verified";
            await m.fetch();
            check(
                (await m.resolveRef("refs/remotes/origin/" + phone)) === tip,
                "tracking-ref"
            );
            await this.clean();
        });
        return tip;
    }
    async reopen() {
        await this.step("Reopen and verify", async () => {
            await this.scope(this.spec.branch);
            const tip = await this.head();
            await this.merged(tip);
            await this.publishCheck(tip);
            await this.clean(true);
        });
    }
}
