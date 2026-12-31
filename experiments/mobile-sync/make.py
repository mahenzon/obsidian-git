"""Build the disposable mobile lab. Only synthetic content goes in the vault."""

import base64, hashlib, json, os, random, subprocess, sys, tempfile, zipfile
from pathlib import Path

src = Path(__file__).resolve().parent
release, engine, lib, out = [Path(p).resolve() for p in sys.argv[1:]]
out.mkdir(exist_ok=True, parents=True)
device = engine.name == "device.js"
name = "Git Lab 2.3" if device else "Git Lab 1.1"
env = dict(
    os.environ,
    GIT_CONFIG_GLOBAL=os.devnull,
    GIT_CONFIG_NOSYSTEM="1",
    GIT_TERMINAL_PROMPT="0",
    GIT_AUTHOR_DATE="2026-12-01T10:00:00Z",
    GIT_COMMITTER_DATE="2026-12-01T10:00:00Z",
)


def git(d, *args, data=None):
    return subprocess.check_output(
        [
            "git",
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "commit.gpgsign=false",
            "-c",
            "user.name=Device",
            "-c",
            "user.email=test@example.invalid",
            *args,
        ],
        cwd=d,
        input=data,
        env=env,
    )


def put(p, b):
    p.parent.mkdir(parents=True, exist_ok=True)
    if type(b) == bytes:
        p.write_bytes(b)
    else:
        p.write_text(b if isinstance(b, str) else json.dumps(b, indent=2))


def sha(b):
    return hashlib.sha256(b).hexdigest()


def encoded(data):
    return base64.b64encode(data).decode("ascii")


def pack(repo, head, base):
    return git(
        repo,
        "pack-objects",
        "--stdout",
        "--revs",
        data=(head + "\n^" + base + "\n").encode(),
    )


def create(tmp, vault, short=False):
    repo = tmp / ("small" if short else "big")
    repo.mkdir()

    def g(*a):
        return git(repo, *a).decode().strip()

    def save(label):
        g("add", "--all")
        g("commit", "-qm", label)
        return g("rev-parse", "HEAD")

    g("init", "-q", "-b", "main")
    for k, v in [
        ("core.filemode", "false"),
        ("user.name", "Device"),
        ("user.email", "test@example.invalid"),
    ]:
        g("config", k, v)
    one = "Notes/One.md"
    two = "Notes/Two.md"
    original = "# Shared\none\ntwo\nthree\nfour\nfive\nsix\n"
    put(repo / one, original)
    put(repo / two, "Base\n")
    put(repo / ".gitignore", ".DS_Store\n")
    if not short:
        for i in range(2998):
            put(
                repo / f"Sample/{i%60:02d}/{i:04d}.md",
                f"# Sample {i}\n\n" + sha(str(i).encode()) * 32 + "\n",
            )
        put(repo / "Media/blob.bin", random.Random(572).randbytes(4 * 1024 * 1024))
    base = save("Shared history")
    g("remote", "add", "origin", "https://fixture.invalid/lab.git")
    g("update-ref", "refs/remotes/origin/main", base)
    g("branch", "--set-upstream-to=origin/main", "main")
    meta = {"base": base, "trees": {}, "packs": {}, "first": original}

    def remote(label, ancestor):
        head = save(label)
        meta[label] = head
        meta["packs"][label] = pack(repo, head, ancestor)

    if short:
        put(repo / one, original + "peer overlap\n")
        remote("conflict", base)
        g("switch", "--detach", "-q", base)
        put(repo / one, original.replace("Shared", "Desktop"))
        remote("clean", base)
        put(
            repo / one, original.replace("Shared", "Desktop") + "Phone one\nPhone two\n"
        )
        save("Expected replay")
        meta["trees"]["replay"] = g("rev-parse", "HEAD^{tree}")
    else:
        put(repo / two, "Desktop\n")
        remote("ff", base)
        meta["trees"]["ff"] = g("rev-parse", "HEAD^{tree}")
        put(repo / one, original.replace("Shared", "Desktop"))
        remote("merge", meta["ff"])
        text = (repo / one).read_text()
        for label in ["merge", "edit1", "edit2", "edit3"]:
            text += "Phone " + label + "\n"
            put(repo / one, text)
            save("Expected " + label)
            meta["trees"][label] = g("rev-parse", "HEAD^{tree}")
    # Build fresh checkouts. Do not copy hooks, machine paths or unrelated objects.
    clean = tmp / ("r-mini" if short else "r-main")
    git(tmp, "init", "-q", "-b", "main", str(clean))
    git(clean, "fetch", "-q", str(repo), base)
    git(clean, "checkout", "-q", "-B", "main", base)
    for k, v in [
        ("core.filemode", "false"),
        ("user.name", "Device"),
        ("user.email", "test@example.invalid"),
    ]:
        git(clean, "config", k, v)
    git(clean, "remote", "add", "origin", "https://fixture.invalid/lab.git")
    git(clean, "update-ref", "refs/remotes/origin/main", base)
    git(clean, "branch", "--set-upstream-to=origin/main", "main")
    git(clean, "repack", "-adq")
    assert not git(clean, "status", "--porcelain")
    git(clean, "fsck", "--strict", "--no-dangling")
    meta["seed"] = {}
    if not short:
        meta["media"] = g("rev-parse", base + ":Media/blob.bin")
    for folder in (["Replay"] if short else ["JS", "WASM"]):
        target = vault / folder
        for p in clean.rglob("*"):
            if not p.is_file():
                continue
            rel = p.relative_to(clean).as_posix()
            if (
                rel.startswith(".git/")
                and rel
                not in (
                    ".git/config",
                    ".git/HEAD",
                    ".git/index",
                    ".git/refs/heads/main",
                    ".git/refs/remotes/origin/main",
                )
                and not rel.startswith(".git/objects/pack/")
            ):
                continue
            if rel.endswith(".rev"):
                continue
            put(target / rel, p.read_bytes())
        assert not git(target, "status", "--porcelain")
        assert git(target, "rev-parse", "HEAD").decode().strip() == base
        git(target, "fsck", "--strict", "--no-dangling")
        if folder != "WASM":
            for file in sorted(target.rglob("*")):
                if file.is_file() and (
                    file.name == ".gitignore"
                    or ".git" in file.relative_to(target).parts
                ):
                    meta["seed"][file.relative_to(target).as_posix()] = encoded(
                        file.read_bytes()
                    )
    meta["packs"] = {k: encoded(b) for k, b in meta["packs"].items()}
    return meta


with tempfile.TemporaryDirectory() as work:
    tmp = Path(work)
    vault = tmp / name
    plugin = vault / ".obsidian/plugins/git-sync-lab"
    put(
        vault / "START HERE.md",
        (src / ("DEVICE.md" if device else "START.md")).read_text(),
    )
    put(vault / ".obsidian/app.json", {"spellcheck": False, "showInlineTitle": True})
    put(vault / ".obsidian/community-plugins.json", ["git-sync-lab"])
    put(
        plugin / "manifest.json",
        dict(
            id="git-sync-lab",
            name="Git Lab",
            author="Local experiment",
            version="2.3.0" if device else "1.1.0",
            minAppVersion="1.13.0",
            description="Disposable offline sync comparison with a local report.",
            isDesktopOnly=False,
        ),
    )
    config = {"big": create(tmp, vault), "small": create(tmp, vault, True)}
    config["big"]["packs"]["empty"] = encoded(
        git(tmp / "big", "pack-objects", "--stdout", data=b"")
    )
    put(
        vault / ".obsidian/lab-marker.json",
        {"format": "sync-check-572-v11", "base": config["big"]["base"]},
    )
    if device:
        js = engine.read_text()
        assert 'require("obsidian")' in js
        js = js.replace('require("obsidian")', "offlineObsidian572")
        config["device"] = True
        put(
            plugin / "main.js",
            (src / "offline.cjs").read_text()
            + "\n"
            + js
            + "\n;((fixture,api)=>{const {git,Manager,defaults,WasmGit,mobileManager,Journal}=api;\n"
            + (src / "lab.cjs").read_text()
            + "\n"
            + (src / "device.cjs").read_text()
            + "\n})("
            + json.dumps(config)
            + ",module.exports);\n",
        )
    else:
        js = (release / "main.js").read_bytes()
        assert (
            sha(js)
            == "5254eb00e0340bc51040ec35d90bdbb56b0a838d32d107bd259ca9d6a89cefd7"
        )
        js = js.decode()
        assert "var oo=gi;" in js and 'require("obsidian")' in js
        js = js.replace('require("obsidian")', "offlineObsidian572")
        wasm = engine.read_text()
        assert wasm.count('Module["FS"]=FS') == 1
        wasm = wasm.replace(
            'Module["FS"]=FS', 'Module["FS"]=FS;Module.capacity=()=>HEAPU8.byteLength'
        )
        worker = (src / "worker.js").read_text()
        config["worker"] = encoded((wasm + "\n" + worker).encode())
        put(
            plugin / "main.js",
            (src / "offline.cjs").read_text()
            + "\n"
            + js
            + "\n;((fixture,git,Manager,defaults)=>{\n"
            + (src / "lab.cjs").read_text()
            + "\n})("
            + json.dumps(config)
            + ",_e,oo,Fi);\n",
        )
    subprocess.run(["node", "--check", str(plugin / "main.js")], check=True)
    put(plugin / "LICENSE.txt", (src.parent.parent / "LICENSE").read_text())
    for item in ["COPYING", "AUTHORS"]:
        put(plugin / ("libgit2-" + item + ".txt"), (lib / item).read_bytes())
    put(
        plugin / "origin.txt",
        "Obsidian Git 2.45.0, libgit2 1.9.4. Offline lab instrumentation. Corresponding sources and build instructions in the accompanying source package.\n",
    )
    dest = out / (name + ".zip")
    with zipfile.ZipFile(dest, "w", zipfile.ZIP_DEFLATED, compresslevel=5) as z:
        for path in sorted(vault.rglob("*")):
            if path.is_file():
                assert not path.is_symlink()
                # The plugin provisions all Git state on the device. Only ship
                # Markdown in the three sample directories, even for the binary.
                if (
                    path.relative_to(vault).parts[0] in ("Replay", "JS", "WASM")
                    and path.suffix != ".md"
                ):
                    continue
                z.write(path, path.relative_to(tmp).as_posix())
    with zipfile.ZipFile(dest) as z:
        assert z.testzip() is None
    print(dest.name, dest.stat().st_size, sha(dest.read_bytes()))
