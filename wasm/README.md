# Experimental mobile Git backend

Based on Obsidian Git 2.45.0 and libgit2 1.9.4. Use a disposable vault. The mobile default remains isomorphic-git. Native desktop Git keeps its original path. This build retains the upstream plugin ID and replaces an existing installation if copied over it.

Start with the [Android results](../experiments/live-sync/ANDROID.md) for a quick look at sync, folder checks and edits during a scan.

- [Git Live 2.5](../experiments/live-sync/README.md) runs both mobile engines on separate copies of the same sample vault. It uses the actual plugin and pushes to two disposable public branches.
- [Git Lab 2.3](../experiments/mobile-sync/DEVICE.md) runs offline tests using the production manager classes, a synthetic host and a local test peer. It cannot reach a real remote.

## Opt-in build

The separate plugin package is for a second, disposable experiment with the regular Git UI. Use an existing full SHA-1 checkout with a conventional `.git` directory, local author name and email and a configured upstream. On mobile, open **Git → Advanced → Experimental libgit2 (WASM)**, enable it, then restart Obsidian. The setting is per device and vault. For linear rebase, also enable **Rebase linear commits on pull (WASM)**. Disable the first switch and restart to return to JavaScript. Keep automatic Git tasks off while testing.

- The worker owns full status, staging, ordinary commits, fetch, fast-forward, merge, linear rebase and non-force push. The UI, commit templates, selection rules, clone, history, diff, unstage, amend, branch tools and other commands continue to use existing plugin code.
- Fetch and push use the current branch's configured upstream and require a canonical GitHub HTTPS remote. The host supplies the saved username and Obsidian secret at request time. The worker receives only Git protocol data. No credentials belong in the repository URL or a report. A timeout may leave a push outcome uncertain. Fetch and check the remote before retrying.
- The worker reconstructs a private repository from validated object paths, refs and the real index. The current branch maps to a private name. Explicit refspecs select the real upstream. The worker never checks out a file in the user's vault. Commits honor staged content, including partially staged files.
- Git objects are grouped by size before loading. The worker takes ownership of transferred object buffers and reuses a single allocation per hash batch. Stage inputs are transferred separately from the index and recovery data. App memory also includes the JS heap, file buffers and worker filesystem. The reported WASM capacity is only linear memory.
- Ordinary Commit All applies staging and commit in one worker request with one recovery record. An error before that record is created leaves the on-disk index unchanged. Explicit staging, amend, pre-staged selections and messages requiring a staged file list keep the separate operations. A content-only pull rechecks the affected paths while keeping a valid directory listing.
- Local writes use a journal keyed by the vault name and resource pathname. Each operation opens one IndexedDB connection. Separate strict transactions persist the recovery record and clear it after read-back. Where supported, Web Locks serialize journal writes and recovery across managers on the same origin. Otherwise a queue protects managers in the same plugin instance. The record contains file data for pending changes. Up to eight preflight reads can overlap. Writes stay sequential. Objects go first, then worktree files, index and refs. Each write is checked again and read back. Restart in the same vault to replay an interrupted operation. The plugin refuses to overwrite a third version. Preserve the vault and app storage if recovery stops. Moving the vault or clearing WebView storage can break recovery. Concurrent writers, open editor buffers and OS-level torn writes remain risks. The adapter provides no multi-file atomic commit.
- Conflicts stop integration without installing the candidate checkout. A distinct worker response identifies conflicts before any vault write. The manager discards that worker and relists the vault, keeping verified file stamps, pending audits and edits. Unexpected failures still request full verification. A silent edit that preserves timestamps can remain undetected until an audit, as during normal cached status. Resolve with a separate Git client. Successful rebase keeps the original tip under `refs/obsidian-backup/<old-oid>`. There is no interactive rebase conflict editor. Pull requires the default conflict strategy and no staged changes.
- Use small, ordinary vaults. The prototype excludes shallow or detached checkouts, sparse indexes, submodules, symlinks, Git attributes and special Git configurations. Incoming changes to protected settings paths are blocked. Limits include 16 MiB per tracked file or outbound request, 32 MiB for a stage batch or response, 96 MiB of compressed Git objects at initialization, and 60,000 entries per listing walk. A memory-constrained device may fail earlier. Unsupported operations should be retried only after reviewing repository state and switching back to the standard backend.

## How file checks work

**Checking one folder.** Git verifies file contents within the requested folder and its subfolders. It still checks paths, ignore rules and Git metadata across the vault. Unrelated edits and pending checks stay available for the next vault-wide command.

**Checking the whole vault.** With more than 64 tracked files, Source Control can show a preview marked **Verifying files on disk…**. It checks the active note, four recent paths, staged files, paths without timestamps and edits reported by Obsidian first. Commands such as Commit All finish outstanding checks before using the file list.

**Coming back to Obsidian.** Verification pauses while the app is hidden. On return or after five minutes, Git checks again. If another app changes a file without changing its size or timestamps and Obsidian receives no event, the change may stay hidden until verification. Use **Git → Verify all files from disk (WASM)** to check immediately.

<details>
<summary>How the worker handles caching, interruptions and staging</summary>

- The worker starts while Obsidian lists files. Later status checks can reuse index and ignore results only when fresh Git metadata, ordered paths and ignore rules match. The plugin compares visible paths, invalidates the listing on vault events and refreshes it within ten seconds on subsequent scans.
- Git hashes tracked files as blobs and saves path, size, times and object ID in vault-scoped preferences. It reuses clean hashes only when file metadata and index IDs match. After an interruption it saves pending paths separately so it knows which files to check first.
- When a file arrives or moves during a scan, Git lists paths again and can keep verified results for unaffected files. A folder change also invalidates its descendants. On resume, outstanding reads finish before the new audit starts. If a file disappears during a foreground read, Git lists paths again and confirms the file is absent before reporting a deletion. A refresh restarts verification after other read errors.
- Background verification handles up to 32 files per turn in groups of 16. Foreground verification keeps up to 16 reads in flight and hashes batches of up to 96 files. Reads can overlap hashing with a 4 MiB target across both batches based on reported sizes. Large files and files of unknown size are read individually. A failed batch waits for other reads and the current worker call to finish before releasing the queue.
- Staging rereads the selection in groups of up to eight, with a 4 MiB target. It enforces file and selection limits on the actual bytes and reads ignore rules after the content. Incoming changes require the original bytes to match exactly on disk, or the path to remain absent if it was absent before.

</details>

## Build and verification

Use Node 24, pnpm 11.29.1, Python 3.11 or later, Git, Emscripten 4.0.23, CMake and Ninja. This branch omits generated engine files. Build the module before bundling the plugin. Run the following from the project root, using a fresh sibling directory for libgit2 and adjusting the SDK path.

```sh
git clone --branch v1.9.4 --depth 1 https://github.com/libgit2/libgit2.git ../libgit2
SDK_DIR=/path/to/emsdk LIBGIT2_DIR="$PWD/../libgit2" bash wasm/build.sh
corepack pnpm@11.29.1 install --frozen-lockfile
corepack pnpm@11.29.1 run all
corepack pnpm@11.29.1 run build
node esbuild.config.mjs production device
python3 experiments/mobile-sync/make.py . wasm/device.js ../libgit2 ../out
```

Without engine files the ordinary build keeps JavaScript available. The device build fails if the engine is absent. The device generator checks syntax and creates and verifies the native Git fixtures before packaging.

On macOS, use disposable test profiles with your own Obsidian 1.16.2 app package. Place `obsidian-1.16.2.asar` in `../out`, install the locked dependencies from `experiments/mobile-sync` and make `classic-level` available alongside the copied runners. The desktop driver verifies the ASAR checksum. The integration runner targets the standard macOS Obsidian application.

```sh
cp experiments/mobile-sync/{desktop,integration}.mjs ../out/
DEVICE=1 node ../out/desktop.mjs synthetic
for mode in storage corrupt existing fault; do DEVICE=1 node ../out/desktop.mjs "$mode"; done
node ../out/integration.mjs .
node ../out/integration.mjs . --cold-command
node ../out/integration.mjs . --cold-background
node ../out/integration.mjs . --interruption
node ../out/integration.mjs . --combined-interruption
node ../out/integration.mjs . --github-read
```

The first runner checks the archived vault, native object integrity, outgoing packs and exported reports. Integration uses the production bundle in a fresh desktop profile with mobile manager selection forced. It tests HTTP Basic authentication using test values and a local bare Git server. The two cold modes start with two changes, check the active note before all other files are verified and test immediate rebase and sync or automatic completion after a rejected fetch. The two interruption modes stop only their disposable child processes, once while staging and once during a combined commit. The optional GitHub check allows anonymous upload-pack requests for the public upstream repository only. It never pushes to GitHub.
