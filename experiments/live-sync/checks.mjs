import { readCommit } from "isomorphic-git";
import { requestUrl } from "obsidian";

// Embedded by package.mjs. The URL, refs and acceptable trees never come
// from the network, the public repository, notes or the report.
export const fixture = LIVE_FIXTURE;
const f = fixture;
const root = "TestRepo/";
const phone = "live-phone";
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
    const large = new Uint8Array(4 * 1024 * 1024);
    for (let i = 0; i < large.length; i++) large[i] = i & 255;
    const files = Object.entries(f.seed).map(([name, value]) => [
        name,
        bytes(value),
    ]);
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
    constructor(git, step) {
        this.git = git;
        this.m = git.gitManager;
        this.v = git.app.vault;
        this.a = this.v.adapter;
        this.step = step;
    }
    async scope(branch) {
        const p = this.git,
            m = this.m;
        check(
            p.gitReady &&
                m === p.gitManager &&
                typeof m.audit === "function" &&
                m.metrics,
            "wasm-not-active"
        );
        check(
            p.settings.basePath === "TestRepo" &&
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
            info.current === phone &&
                info.remote === "origin" &&
                info.tracking === "origin/" + branch &&
                (await m.getRemoteUrl("origin")) === f.url,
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
            "branch." + phone + ".merge",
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
        const s = audit ? await this.m.audit() : await this.m.status();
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
            "Merge upstream"
        );
        check(
            parents.length === 2 && parents[1] === f.refs[phone],
            "merge-parents"
        );
        await this.chain(parents[0], "replay", f.refs["live-rebase"]);
        check(
            (await this.a.read(root + "Shared.md")) === f.merged,
            "merged-note"
        );
        check(
            (await this.a.read(root + "Peer.md")) ===
                "Clean upstream for linear rebase\n",
            "peer-note"
        );
        check(
            (await sha256(
                await this.a.readBinary(root + "Media/phone.bin")
            )) === (await sha256(bytes(f.binary))),
            "phone-binary"
        );
    }
    async publishCheck(tip) {
        for (const ms of [0, 1500, 3500, 7000]) {
            if (ms) await wait(ms);
            if ((await advertised()).get(phone) === tip) return;
        }
        throw new CheckError("push-not-confirmed");
    }
    async edit(second) {
        const file = this.v.getFileByPath(root + "Shared.md");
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
            check(!(await this.a.exists(root + path)), "existing-attachment");
            await this.v.createBinary(root + path, bytes(f.binary));
            names.push(path);
        }
        const s = await this.m.status();
        check(
            !s.verifying &&
                !s.staged.length &&
                s.changed.length === names.length &&
                names.every((path) =>
                    s.changed.some((row) => row.path === path)
                ),
            "unexpected-selection"
        );
        const count = await this.m.commitAll({
            status: s,
            message: second ? "Phone edit two" : "Phone edit one",
        });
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
        await step("Verified status", async () => this.clean(true));
        await step("Authenticated fetch", async () => {
            await m.fetch();
            check(
                (await m.resolveRef("refs/remotes/origin/live-ff")) ===
                    f.refs["live-ff"],
                "fetch-tip"
            );
        });
        await step("Fast-forward and attachments", async () => {
            check(
                (await m.pull()).status === "updated" &&
                    (await this.head()) === f.refs["live-ff"],
                "ff-tip"
            );
            check(
                !(await this.a.exists(root + "Old.md")) &&
                    !(await this.a.exists(root + "Remove.md")) &&
                    (await this.a.read(root + "Moved.md")) === "Rename me\n" &&
                    (await this.a.read(root + "Incoming.md")) ===
                        "New on the peer\n",
                "incoming-files"
            );
            check(
                (await sha256(
                    await this.a.readBinary(root + "Media/peer.bin")
                )) === f.incoming,
                "incoming-binary"
            );
            await this.clean();
        });
        const old = git.localStorage.getWasmRebase();
        try {
            await step("Two local commits", async () => {
                await this.edit(false);
                await this.edit(true);
                await this.chain(await this.head(), "local", f.refs["live-ff"]);
            });
            const before = await this.head();
            await step("Conflicts preserve local changes", async () => {
                await this.select("live-conflict");
                for (const rebase of [false, true]) {
                    git.localStorage.setWasmRebase(rebase);
                    let stopped = false;
                    try {
                        await m.pull();
                    } catch (e) {
                        if (!String(e).includes("Integration conflict"))
                            throw e;
                        stopped = true;
                    }
                    check(
                        stopped &&
                            (await this.head()) === before &&
                            (await this.a.read(root + "Shared.md")) ===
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
                            root + ".git/refs/obsidian-backup/" + before
                        )
                    ).trim() === before,
                    "backup"
                );
                await this.clean();
            });
            await step("Same-note merge", async () => {
                await this.select(phone);
                git.localStorage.setWasmRebase(false);
                check((await m.pull()).status === "updated", "merge");
                await this.merged(await this.head());
                await this.clean();
            });
        } finally {
            git.localStorage.setWasmRebase(old);
        }
        const tip = await this.head();
        await step("Check outgoing trees", async () => {
            await this.scope(phone);
            await this.merged(tip);
            check(
                (await advertised()).get(phone) === f.refs[phone],
                "upstream-moved"
            );
        });
        await step("Push to live-phone", async () => {
            check((await this.head()) === tip, "branch-changed");
            await this.scope(phone);
            check((await m.push()).status === "pushed", "push-status");
        });
        await step("Read back public branch", async () => {
            await this.publishCheck(tip);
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
            await this.scope(phone);
            const tip = await this.head();
            await this.merged(tip);
            await this.publishCheck(tip);
            await this.clean(true);
        });
    }
}
