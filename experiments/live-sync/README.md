# Git Live 2.5

This is a one-run comparison for a disposable **public** GitHub repository. The ZIP installs the [regular experimental plugin](../../wasm/README.md) with its upstream ID, plus a separate Git Live helper. Only the helper starts enabled. See the [phone instructions](START.md). The helper uses internal Obsidian APIs tested in 1.16.2. Do not copy it into a personal vault.

## Design

The helper provisions three independent copies of one 3,000-note tree. Each copy starts from the same commit, index, object pack and attachments. The helper reloads the actual plugin for each operation group, selects the backend using the normal vault setting, and runs its methods through the Git command queue. It restores the initial TestRepo setting. Automatic sync stays off.

| Folder | Backend | Workload |
| --- | --- | --- |
| TestRepo | libgit2 WASM | Fast-forward, two edits, stage and commit separately, merge, publish to live-wasm and reopen |
| JsRepo | isomorphic-git | Same starting tree, file changes and checks, publish to live-js and reopen |
| Replay | libgit2 WASM | Same initial changes, then intentional conflicts, linear rebase with backup and local journal recovery. No push |

The shared inputs are live-base, live-ff, live-conflict and live-rebase. The two output branches start at the same independent first-line change. The helper verifies expected Git tree IDs, parents, messages, synthetic identities and the configured destination. It builds and checks both candidate histories before sending either. Each push is non-forced. The JS test manager pins its transport to the Git services of the generated URL. Never run this concurrently with another writer.

The report records candidate IDs and separate publication states. A candidate ID alone does not establish publication. The helper marks a branch verified after independently reading the public advertisement. It also checks the tracking ref after fetching. On a timeout or partial success, retain the report and inspect both remote refs before doing anything else. The helper does not retry writes. A successful run consumes both starting tips.

See the [Android results](ANDROID.md) for the GitHub sync check, the corrected reopen comparison and the follow-up verification tests. The [paired desktop runs](RESULTS.md) compare conflict handling in two WASM builds.

## Interpretation

- One run gives paired observations. WASM runs first, then JavaScript. Filesystem caches, network traffic, server timing and temperature can change between them. Do not infer a general speedup from one phone run.
- Manager startup includes plugin reinitialization. Initial status includes first use of the engine. The initial WASM check explicitly verifies all files. JS uses its own status matrix. The following warm check uses the normal status path. Neither measurement is app launch time.
- Each backend runs its normal fetch policy. JavaScript may fetch other advertised branches while WASM requests just the tracked branch. Pull includes its own fetch. Network timings are end-to-end plugin actions with different transfer volumes. Do not sum them into an engine-only benchmark.
- Staging and committing are timed separately. The application can also combine them in Commit All. Replay tests are reported separately because the standard JS manager has no linear rebase. Reopen verifies the merged note, attachments, public ref and local status. WASM explicitly audits all files again.
- WASM read counts cover worktree verification, excluding Git metadata. Read and hash timers may overlap. Capacity measures the worker's linear memory, excluding JavaScript and Obsidian. The report uses fixed labels and error codes. Both commits and their time zone offsets are public, while credentials and the local report stay out of Git.

## Build and seed

Follow the [WASM build guide](../../wasm/README.md) first. Use a fresh empty disposable repository. Replace OWNER/REPOSITORY with the GitHub path and use a new output directory. The generator and packager are local. Only the two push commands publish synthetic commits.

```sh
python3 experiments/live-sync/prepare.py OWNER/REPOSITORY ../live-fixture
node experiments/live-sync/package.mjs ../live-fixture ../libgit2 ../phone-kit
git -C ../live-fixture/peer remote add origin git@github.com:OWNER/REPOSITORY.git
git -C ../live-fixture/peer push origin refs/heads/live-base
git -C ../live-fixture/peer push --atomic origin refs/heads/live-ff refs/heads/live-conflict refs/heads/live-rebase refs/heads/live-js refs/heads/live-wasm
```

Ship only `../phone-kit/Git-Live-2.5.zip`. It contains visible notes and the hidden settings folder. The helper writes Git metadata and binary attachments through the vault adapter and checks every written payload. This avoids truncated binary files and missing nested Git directories on mobile extraction.

## Desktop checks

The macOS runner uses disposable Obsidian profiles and a freshly extracted copy of the kit. It forces mobile mode and instruments only the extracted copy. Place the official `obsidian-1.16.2.asar` next to the phone-kit directory. The runner verifies its checksum. Install the driver with the offline lab lockfile.

```sh
mkdir ../live-driver
cp experiments/mobile-sync/{package.json,pnpm-lock.yaml} ../live-driver/
cp experiments/live-sync/desktop.mjs ../live-driver/
(cd ../live-driver && pnpm install --frozen-lockfile --ignore-scripts)
for mode in local --dirty --denied --no-secret --wrong-remote --extra-commit --js-proxy --js-pushurl --second-timeout; do
    node ../live-driver/desktop.mjs ../phone-kit ../live-fixture "$mode"
done
node ../live-driver/desktop.mjs ../phone-kit ../live-fixture --github-read
```

Local runs use a loopback Git server and test credentials. Native Git verifies the pushed trees and object databases. The timeout case loses the second response after the server accepts the write and checks that reopening preserves the stopped report. The optional GitHub rehearsal allows anonymous upload-pack requests only. It stops before the first push and requires the original remote tips.

For independent verification after the phone test, use a fresh bare clone. Run `git fsck --full --strict --no-dangling`, compare both output commits with the report, and compare both trees with `trees.merge2` in the generated fixture. Check that the input branches still match `refs`.

The following commands check both report sections, object integrity, all generated trees, parent order, test identities and input refs with native Git.

```sh
git clone --bare https://github.com/OWNER/REPOSITORY.git ../observed.git
python3 experiments/live-sync/verify.py ../live-fixture 'Git Live report.md' ../observed.git
```
