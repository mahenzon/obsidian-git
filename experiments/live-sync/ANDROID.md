# How fast is Obsidian Git on Android?

We tried two Git engines on the same Android phone with Obsidian 1.16.2 and a vault of 3,000 generated notes. One was the usual JavaScript engine, isomorphic-git. The other was libgit2 compiled to WebAssembly (WASM), an [optional experiment](../../wasm/README.md).

**Both synced successfully with GitHub.** When we reopened the vault, either engine could show the usual Git status in about 0.7 seconds. Reading every file took much longer. The most useful improvement was letting Git skip unrelated notes when you check one folder.

## What happens when you check a folder?

With the updated WASM build, checking a folder of 50 notes took **0.88 seconds** on the first try. Git verified the contents of those 50 notes. It still looked at file names, ignore rules and Git metadata across the vault.

We then asked for the status of the whole vault. The first preview appeared in 0.33 seconds, with 2,950 files still waiting for verification. Finishing those checks took another 13.35 seconds. The preview lets you see changes early. Wait for verification to finish before treating the vault as clean.

## What if you edit a note during a scan?

We tried a full scan twice on the same phone.

| What happened during the scan | Time | Files checked, including repeat checks |
| --- | ---: | ---: |
| We left the vault alone | 12.35 s | 3,004 |
| We edited one note and moved another into the vault | 14.99 s | 3,006 |

Git caught both changes, even though the edited note stayed the same size. It needed **two extra checks**. Once we restored the samples, Git reported a clean vault.

In the first scan, file reads took 11.87 seconds and hashing took 0.13 seconds. Those steps can overlap. That’s why we focused on how many files Git reads.

## Does WASM make Git faster?

We couldn’t pick a consistent winner. In our first test, WASM reread the entire vault while JavaScript could reuse saved information. We repeated the test with equivalent work and switched which engine ran first.

| Check after reopening | Ran first | WASM | JavaScript |
| --- | --- | ---: | ---: |
| Usual status, round 1 | WASM | 680 ms | 726 ms |
| Usual status, round 2 | JavaScript | 751 ms | 645 ms |
| Read every file, round 1 | JavaScript | 13.79 s | 17.31 s |
| Read every file, round 2 | WASM | 16.42 s | 16.41 s |

WASM finished about 3.5 seconds sooner in one full scan. In the other, the two finished within 6 milliseconds of each other. These are status times on one phone. They exclude app startup and connecting to GitHub.

## What did we sync?

Both engines fetched updates, fast-forwarded, staged and committed edits, merged changes to the same note, and pushed to separate GitHub branches. We used [native Git](verify.py) to check both histories. All notes and attachments matched at the end.

We also tried a linear rebase with a backup, deliberate conflicts and recovery after an interrupted write in a separate WASM checkout. Those checks passed. JavaScript remains the default on mobile.

<details>
<summary>Test setup and how to check the results</summary>

- The tests used isomorphic-git 1.45.13 and libgit2 1.9.4. The [Git Live 2.5 instructions](README.md) cover the GitHub sync test. The two branches ended at Git tree `4a9ae66deb5f2dc7a23f4bcf915fc7f3a943bc55`.
- Git Reopen 2.6 used separate copies of the merged tree with 3,000 notes, three attachments and one ignore file. Both offline sessions reopened within the WASM verification interval. For the full checks, we requested a WASM audit and cleared timestamps in the JavaScript index while keeping paths and blob IDs. Each engine read 3,004 files. We excluded manager initialization and left OS caches alone.
- Git Scan 2.7 ran only the newer WASM build on Android. The counters cover file contents used for verification. They exclude Git metadata and directory listings. The verifier can reuse ignore file contents already read during that scan. Separate desktop trials with the mobile backend recorded 6,008 checks before the change and 3,006 after it for the same two edits.
- The two offline phone tests used separate helpers. To check the underlying behavior locally, run `pnpm run test tests/gitManager/wasmWorktree.test.ts` from the project root after installing dependencies. The [tests](../../tests/gitManager/wasmWorktree.test.ts) cover folder boundaries, edits, directory replacement and interrupted scans. They don’t measure phone speed. See also the [desktop conflict tests](RESULTS.md).

</details>
