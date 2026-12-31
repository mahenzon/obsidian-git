"""Create a synthetic Git peer, an isolated starting checkout and tree oracles.
No network operations. Use a new output directory for each fixture.
"""
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys

repo, out = sys.argv[1:]
if not re.fullmatch(r"[a-zA-Z0-9-]+/[a-zA-Z0-9_.-]+", repo) or repo.endswith(".git"):
    raise SystemExit("Expected owner/repository without a .git suffix")
out = Path(out).resolve()
out.mkdir(parents=True, exist_ok=True)
peer, seed = out / "peer", out / "seed"
peer.mkdir()
seed.mkdir()
url = f"https://github.com/{repo}.git"
env = dict(PATH=os.environ["PATH"], TMPDIR=os.environ.get("TMPDIR", "/tmp"), GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1",
           GIT_TERMINAL_PROMPT="0", GIT_AUTHOR_DATE="2026-01-01T10:00:00Z",
           GIT_COMMITTER_DATE="2026-01-01T10:00:00Z")


def git(cwd, *args):
    return subprocess.check_output(
        ["git", "-c", "core.hooksPath=/dev/null", "-c", "core.autocrlf=false",
         "-c", "user.name=Git Live Fixture", "-c", "user.email=peer@example.invalid",
         *args], cwd=cwd, env=env, text=True).strip()


def put(name, data):
    path = peer / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data if isinstance(data, bytes) else data.encode())


def save(message):
    git(peer, "add", "--all")
    git(peer, "commit", "-qm", message)
    return git(peer, "rev-parse", "HEAD")


def switch(name, parent):
    git(peer, "switch", "-q", "-c", name, parent)


git(peer, "init", "-q", "-b", "live-base")
# Preserve the original live-phone fixture bytes so existing input refs
# can be reused. The comparison publishes only to live-js and live-wasm.
put("README.md", "# Disposable Git sync checks\n\nSynthetic notes and binary fixtures only.\n"
    "The live-phone branch receives a verified test merge from Obsidian.\n")
put(".gitignore", ".DS_Store\n.obsidian/\n.trash/\n")
shared = "# Shared note\n\nFirst section\n\nSecond section\n\nThird section\n\nLast line\n"
put("Shared.md", shared)
put("Peer.md", "Initial peer note\n")
put("Old.md", "Rename me\n")
put("Remove.md", "Remove me\n")
for i in range(2995):
    body = hashlib.sha256(f"note-{i}".encode()).hexdigest() * 32
    put(f"Notes/{i % 60:02d}/{i:04d}.md", f"# Test note {i}\n\n{body}\n")
put("Media/large.bin", bytes(range(256)) * 16384)
put("Media/peer.bin", bytes([0, 1, 2, 255]))
base = save("Create 3,000 synthetic notes and two binary fixtures")
git(seed, "init", "-q", "-b", "live-phone")
git(seed, "fetch", "-q", str(peer), base)
git(seed, "checkout", "-q", "-B", "live-phone", base)
for key, value in [("core.filemode", "false"), ("user.name", "Git Live Phone"),
                   ("user.email", "phone@example.invalid")]:
    git(seed, "config", key, value)
git(seed, "remote", "add", "origin", url)
git(seed, "update-ref", "refs/remotes/origin/live-ff", base)
git(seed, "branch", "--set-upstream-to=origin/live-ff")
git(seed, "repack", "-adq")
git(seed, "fsck", "--strict", "--no-dangling")
assert git(seed, "status", "--porcelain") == ""

switch("live-ff", base)
(peer / "Old.md").rename(peer / "Moved.md")
(peer / "Remove.md").unlink()
incoming = bytes((i * 13 + 19) % 256 for i in range(65536))
put("Media/peer.bin", incoming)
put("Incoming.md", "New on the peer\n")
ff = save("Send an incoming note, rename, deletion and binary update")
switch("live-conflict", ff)
put("Shared.md", shared.replace("Last line", "Conflicting peer change"))
conflict = save("Create an intentional last-line conflict")
switch("live-rebase", ff)
put("Peer.md", "Clean upstream for linear rebase\n")
rebase = save("Advance a separate note before replay")
switch("live-phone", rebase)
put("Shared.md", shared.replace("# Shared note", "# Edited by peer"))
target = save("Edit the first line for a non-overlapping merge")

# Construct expected trees with native Git. No extra commits are published.
trees = {}
first = shared.replace("Last line", "Phone edit one")
second = first + "Phone edit two\n"
binary = bytes((i * 17 + 3) % 256 for i in range(32768))
for label, parent in [("local", ff), ("replay", rebase), ("merge", target)]:
    git(peer, "switch", "--detach", "-q", parent)
    for i, contents in enumerate([first, second], 1):
        if label == "merge":
            contents = contents.replace("# Shared note", "# Edited by peer")
        put("Shared.md", contents)
        put("Media/phone.bin", binary)
        git(peer, "add", "--", "Shared.md", "Media/phone.bin")
        trees[label + str(i)] = git(peer, "write-tree")
    # Only the two generated files in this new fixture are changed.
    git(peer, "restore", "--source=HEAD", "--staged", "--worktree", "--",
        "Shared.md", "Media/phone.bin")
git(peer, "switch", "-q", "live-phone")
git(peer, "fsck", "--strict", "--no-dangling")
assert git(peer, "status", "--porcelain") == ""

# Only these two identical starting tips receive public updates.
for branch in ("live-js", "live-wasm"):
    git(peer, "branch", branch, target)
refs = {"live-base": base, "live-ff": ff, "live-conflict": conflict,
        "live-rebase": rebase, "live-js": target, "live-wasm": target}
for name, oid in refs.items():
    assert git(peer, "rev-parse", "refs/heads/" + name) == oid
    assert len(git(peer, "ls-tree", "-r", "--name-only", oid).splitlines()) == 3003
data = dict(url=url, refs=refs, trees=trees, shared=shared, first=first, second=second,
            merged=second.replace("# Shared note", "# Edited by peer"),
            binary=base64.b64encode(binary).decode(),
            incoming=hashlib.sha256(incoming).hexdigest())
(out / "fixture.json").write_text(json.dumps(data, indent=2) + "\n")
print(json.dumps(refs, indent=2))
print("Expected final tree", trees["merge2"])
