// Run from the plugin project root after building the WASM-enabled regular plugin.
import { build } from "esbuild";
import {
    mkdirSync,
    existsSync,
    readFileSync,
    readdirSync,
    copyFileSync,
    writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";

const [input, lib, output] = process.argv.slice(2).map((p) => resolve(p));
const fixture = JSON.parse(readFileSync(join(input, "fixture.json")));
const base = join(input, "seed");
const vault = join(output, "Git Live 2.5");
const settings = join(vault, ".obsidian");
const regular = join(settings, "plugins/obsidian-git");
const helper = join(settings, "plugins/git-live-checks");
const put = (path, data) =>
    writeFileSync(
        path,
        typeof data === "string" ? data : JSON.stringify(data, null, 2)
    );
const plugin = readFileSync("main.js");
assert(
    plugin.includes("Experimental libgit2") &&
        plugin.includes("obsidian-git:wasm-stats-v2:") &&
        plugin.length > 1000000
);
assert(
    /^https:\/\/github\.com\/[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+\.git$/.test(
        fixture.url
    )
);
assert(!readFileSync(join(base, ".git/config"), "utf8").includes("/Users/"));
assert.equal(
    execFileSync("git", ["-C", base, "status", "--porcelain"], {
        encoding: "utf8",
    }),
    ""
);
const paths = execFileSync("git", ["-C", base, "ls-files", "-z"], {
    encoding: "utf8",
})
    .split("\0")
    .filter((p) => p.endsWith(".md"));
assert.equal(paths.length, 3000);
mkdirSync(output, { recursive: true });
mkdirSync(vault);
for (const folder of ["TestRepo", "JsRepo", "Replay"])
    for (const path of paths) {
        const dest = join(vault, folder, path);
        mkdirSync(join(dest, ".."), { recursive: true });
        copyFileSync(join(base, path), dest);
    }
for (const dir of [regular, helper]) mkdirSync(dir, { recursive: true });
for (const file of ["main.js", "styles.css", "manifest.json", "LICENSE"])
    copyFileSync(file, join(regular, file));
for (const file of ["COPYING", "AUTHORS"])
    copyFileSync(join(lib, file), join(regular, "libgit2-" + file + ".txt"));
put(join(settings, "community-plugins.json"), ["git-live-checks"]);
put(join(settings, "git-live.json"), fixture.refs["live-base"]);
put(join(settings, "app.json"), { spellcheck: false });
put(join(regular, "data.json"), {
    basePath: "TestRepo",
    showedMobileNotice: true,
    showStatusBar: false,
    showBranchStatusBar: false,
    refreshSourceControl: false,
    autoPullOnBoot: false,
    autoSaveInterval: 0,
    autoPullInterval: 0,
    autoPushInterval: 0,
    autoBackupAfterFileChange: false,
    updateSubmodules: false,
});
put(join(helper, "manifest.json"), {
    id: "git-live-checks",
    name: "Git Live",
    version: "2.5.0",
    author: "Local experiment",
    description: "Guided checks on an isolated public test repository.",
    minAppVersion: "1.13.0",
    isDesktopOnly: false,
});
fixture.seed = {};
const packs = readdirSync(join(base, ".git/objects/pack")).filter((n) =>
    /^pack-[a-f0-9]{40}\.(pack|idx)$/.test(n)
);
assert.equal(packs.length, 2);
for (const name of [
    ".gitignore",
    ".git/HEAD",
    ".git/config",
    ".git/index",
    ".git/refs/heads/live-phone",
    ".git/refs/remotes/origin/live-ff",
    ...packs.map((n) => ".git/objects/pack/" + n),
])
    fixture.seed[name] = readFileSync(join(base, name)).toString("base64");
await build({
    entryPoints: ["experiments/live-sync/plugin.mjs"],
    outfile: join(helper, "main.js"),
    bundle: true,
    platform: "browser",
    format: "cjs",
    external: ["obsidian"],
    target: "es2020",
    minify: true,
    inject: ["polyfill_buffer.js"],
    define: { LIVE_FIXTURE: JSON.stringify(fixture) },
});
execFileSync("node", ["--check", join(helper, "main.js")]);
copyFileSync("experiments/live-sync/START.md", join(vault, "START HERE.md"));
const zip = join(output, "Git-Live-2.5.zip");
assert(!existsSync(zip), "Choose a fresh output directory");
execFileSync("zip", ["-q", "-X", "-r", zip, "Git Live 2.5"], { cwd: output });
execFileSync("unzip", ["-tq", zip]);
console.log(zip);
