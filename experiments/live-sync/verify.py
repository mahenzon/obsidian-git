"""Verify a completed Git Live 2.5 phone report against a fresh bare clone."""
import json
from pathlib import Path
import re
import subprocess
import sys


def require(value, message):
    if not value:
        raise SystemExit(message)


def verify(fixture, report, repo):
    data = json.loads((fixture / "fixture.json").read_text())
    refs = data["refs"]
    trees = data["trees"]
    blocks = re.findall(r"^~~~json\n(.*?)\n~~~$", report.read_text(), re.M | re.S)
    require(len(blocks) == 2, "Expected the live run and reopen sections")
    run, reopened = map(json.loads, blocks)
    for result in (run, reopened):
        require(result["version"] == "2.5" and result["state"] == "PASS",
                "Incomplete or incompatible phone report")

    def git(*args):
        return subprocess.check_output(
            ["git", "--no-replace-objects", "-C", repo, *args], text=True
        ).strip()

    def commit(oid, kind, message):
        fields = git("show", "-s", "--format=%T%n%P%n%an%n%ae%n%cn%n%ce%n%B", oid).splitlines()
        identity = ["Git Live Phone", "phone@example.invalid"]
        require(fields[0] == trees[kind], f"Wrong {kind} tree")
        require(fields[2:] == identity * 2 + [message], f"Wrong {kind} commit metadata")
        return fields[1].split()

    require(git("rev-parse", "--is-bare-repository") == "true", "Use a bare clone")
    git("fsck", "--full", "--strict", "--no-dangling")
    tips = {key: git("rev-parse", "refs/heads/" + key) for key in refs}
    for key in ("live-base", "live-ff", "live-rebase", "live-conflict"):
        require(tips[key] == refs[key], f"{key} changed")
    for label, branch, message in (
        ("WASM", "live-wasm", "Merge upstream"),
        ("JS", "live-js", "Merge branch 'origin/live-js' into live-js"),
    ):
        require(run["publication"][branch] == "verified", f"Unconfirmed {branch}")
        tip = tips[branch]
        require(run["candidates"][label] == tip, f"Report mismatch for {branch}")
        parents = commit(tip, "merge2", message)
        require(len(parents) == 2 and parents[1] == refs[branch], f"Wrong merge on {branch}")
        first, = commit(parents[0], "local2", "Phone edit two")
        require(commit(first, "local1", "Phone edit one") == [refs["live-ff"]],
                f"Wrong commit chain on {branch}")
        print(branch, tip, "verified")
    print("Both histories match the native fixture. Final tree", trees["merge2"])


if __name__ == "__main__":
    if len(sys.argv) != 4:
        raise SystemExit("Usage: verify.py FIXTURE_DIRECTORY REPORT_FILE BARE_CLONE")
    verify(*map(Path, sys.argv[1:]))
