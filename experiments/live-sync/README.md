# Git Live 2.4

Git Live runs the [experimental Obsidian Git plugin](../../wasm/README.md) in a disposable vault against a dedicated public GitHub repository. The numbered lab version identifies the test vault. The regular plugin retains its upstream ID and version. Keep both plugins out of personal vaults.

## Phone test

Use the [phone instructions](START.md) in a fresh extraction. Only Git Live starts enabled. **Prepare vault** creates a repository in `TestRepo`, sets up the local Git manager for WASM, then enables Git. The helper uses internal Obsidian plugin registry APIs tested with 1.16.2. The credential belongs in Git's device secret selector. The helper never reads or logs it. Automatic sync is off.

**Run live checks** uses the regular plugin's command queue and manager. The two generated phone commits and a merge will be public on `live-phone`. The report stays outside the repository. This test assumes a single writer. Do not edit the fixtures, run Git commands or update the remote while testing.

| Remote branch | Purpose |
| --- | --- |
| `live-base` | Initial tree with 3,000 Markdown notes and two binary files |
| `live-ff` | Incoming rename, deletion, new note and binary update |
| `live-conflict` | Overlapping edit that must stop merge and rebase without losing local edits |
| `live-rebase` | Clean upstream for replaying the two local commits, with a backup ref |
| `live-phone` | Independent first-line edit for a same-note merge and the only push target |

Before pushing, the helper checks the destination, the branch tip, the commit parents, test authors, messages and the exact Git tree IDs computed by native Git. It checks the public ref independently after the push. Reopen repeats the public check and a full disk scan. The test stops on unexpected state. A timeout can leave the push outcome uncertain. Check the remote before another attempt. Use a fresh fixture for a second successful run.

## Build and seed

First follow the [WASM build guide](../../wasm/README.md), including the production bundle. Use a new empty public test repository. Replace `OWNER/REPOSITORY` with its GitHub path. The Python generator and the packager work locally. The two push commands publish the generated history. They do not force-update any branches.

```sh
python3 experiments/live-sync/prepare.py OWNER/REPOSITORY ../live-fixture
node experiments/live-sync/package.mjs ../live-fixture ../libgit2 ../phone-kit
git -C ../live-fixture/peer remote add origin git@github.com:OWNER/REPOSITORY.git
git -C ../live-fixture/peer push origin refs/heads/live-base
git -C ../live-fixture/peer push --atomic origin refs/heads/live-ff refs/heads/live-conflict refs/heads/live-rebase refs/heads/live-phone
```

Ship only `../phone-kit/Git-Live-2.4.zip` to the phone. The ZIP contains visible sample notes and the hidden `.obsidian` directory. Git Live writes the index, object pack, refs and attachments through the vault adapter during preparation to avoid missing hidden files and truncated binary files during extraction.

## Desktop checks

Use a trusted, freshly generated kit. The macOS runner launches isolated instances of Obsidian with a fresh profile and a copy of the kit. It forces the mobile backend and adds instrumentation to the extracted plugins. Place the official `obsidian-1.16.2.asar` next to the `phone-kit` directory. The runner checks its hash. To install the driver dependency, use a separate sibling directory with the lockfile from the offline lab.

```sh
mkdir ../live-driver
cp experiments/mobile-sync/{package.json,pnpm-lock.yaml} ../live-driver/
cp experiments/live-sync/desktop.mjs ../live-driver/
(cd ../live-driver && pnpm install --frozen-lockfile --ignore-scripts)
for mode in local --dirty --denied --no-secret --wrong-remote --extra-commit; do
    node ../live-driver/desktop.mjs ../phone-kit ../live-fixture "$mode"
done
node ../live-driver/desktop.mjs ../phone-kit ../live-fixture --github-read
```

The local run uses an authenticated loopback Git server, relaunches the app and checks the resulting trees and object databases with native Git. Negative cases exercise an extra file, an authentication error, missing credentials, a changed remote and an unexpected commit. The optional GitHub run allows only anonymous upload-pack requests and stops before push. It needs the original remote tips.

For a separate native check after the phone push, clone the public repository, run `git fsck --strict --no-dangling` and compare `git rev-parse origin/live-phone^{tree}` with `trees.merge2` in `../live-fixture/fixture.json`. The other four branches should still match `refs`. The tip should match the report.
