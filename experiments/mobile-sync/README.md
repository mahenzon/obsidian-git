# Obsidian Git mobile sync lab

For the current offline vault, use [the 2.3 device guide](DEVICE.md) and [the build instructions](../../wasm/README.md). It exercises the regular mobile manager with a simulated peer. For an isolated public GitHub repository use [Git Live](../live-sync/README.md).

The remainder documents the earlier standalone 1.1 fixture. Its [proposal](PROPOSAL.md) predates the opt-in backend.

## Android setup in version 1.1

The original Android report completed in 327.2 ms with three setup errors and no measured cycles. Both a missing branch-ref file and a missing offline pack produced the same error pattern in desktop reproductions. The original report did not distinguish those cases.

The ZIP now carries the sample Markdown files and one plugin. The plugin embeds the prepared Git metadata, peer packs and worker. It builds each repository through the Obsidian adapter after the user starts the test. It checks each write byte-for-byte, restores the exact 4 MiB test attachment from the native pack with a separate JS reader and verifies the starting commit. No extracted Git directories, standalone pack files or worker scripts are needed. The hidden `.obsidian` directory is still required for Obsidian to discover the plugin.

The `setup` record is created before the first sample read. `notes` is the indexed sample count, `verifiedFiles` counts successfully read-back metadata files, and `prepareMs` measures test repository preparation separately from each engine's setup and sync calls. This preflight reads the Git pack and may warm OS caches. It also adds memory overhead from the embedded test data. Report errors include a named operation and a short category without exception text or user paths. A failure during setup says nothing about engine speed.

## What runs

One local plugin exposes **Run checks**, **Check resume** and **Open report**. A start dialog offers the same workflow. The test does not run until requested. The root note `Git Lab report.md` is updated during the run, including before optional suspension. A fresh extraction is required to repeat. The marker, original branch tips and sample contents protect against accidental reuse. Do not copy this plugin into a real vault. Community plugins run with the app's permissions.

- Two independent, initially identical repositories each contain 3,000 Markdown files and a 4 MiB binary. JS runs first. It uses the official 2.45.0 mobile manager with a minimal plugin host. WASM uses a custom C binding to libgit2 1.9.4, a worker, a MEMFS copy and explicit adapter write-back. Each starts with a clean index. Only the lab repositories may be re-indexed this way.
- Each client performs a fast-forward, a divergent merge of edits to different lines in the same note, then three outgoing edits. The lab checks clean status, file contents, parent relationships, acknowledged branch tips and exact expected Git tree IDs computed by native Git when building the ZIP. A separate small repository exercises overlapping changes, conflict aborts, replay of two commits in order, and rejection and retry of a push.
- The display check measures three direct single-file queries and three full status calls. It checks a second edit and compares the JS result for an unstaged edit with a partially staged one. The worker check deliberately omits an event, explicitly sends the same-size edit, and restores the file. The optional resume step waits for a real document visibility transition, checks the retained worker and branch, then repeats the omitted-event test. The omitted event is simulated after return. It does not involve another app editing the vault while suspended.
- Offline Git traffic goes through a fixed local peer. It provides precomputed native Git packs, inspects requested ref changes and pack headers, checks the push pack trailer if Web Crypto is available, and simulates receipt or rejection. No listener, account, personal repository or internet remote is needed. The peer does not build a complete server-side object database. The macOS driver separately checks the captured push packs with native Git. Git operations on the WASM path are performed by libgit2. The lab also uses JS to independently read the resulting commits.
- The report records platform family, Obsidian and lab versions, timings, operation outcomes, quantities and fixed diagnostic codes. It omits sample contents, user identity, tokens, local paths and stack traces. There is no automatic upload. The optional desktop driver writes developer diagnostics outside the test vault. Do not share its generated profiles.

## Interpreting a report

All durations are in milliseconds. `setup.JS.initialStatusMs` is the first manager status. `setup.WASM.setupMs` includes initialization, input reads, progress checkpoints and index priming. `wasmCapacityBytes` is the largest observed WASM linear memory capacity, excluding the JS heap, file buffers and app overhead. It cannot establish peak physical memory. Each client runs in the same app, with JS first, so OS caches and memory pressure may carry over.

A cycle uses `vault.modify` and includes the initial and final full status checks, staging and committing on outbound edits, fetch, integration, optional push, and worker persistence. JS `pull` includes `fetch`. Tree verification and reporting occur afterward. The first fast-forward can include substantial first-use costs. The three outgoing cycles are the repeated comparison. One merge and one fast-forward per engine are correctness probes with illustrative timings. Do not combine these offline timings with a real HTTP benchmark. The binary exercises initial copying and status. It is not uploaded.

`unfedStatus = 0` followed by `reconciledStatus = 1` shows the stale mirror problem. A passing test confirms detection after reconciliation and restoration. `ambiguous = true` means a single-file query cannot distinguish partial staging. `NO VISIBILITY EVENT` means suspension was not observed. `RESUME PENDING` can mean the app was killed, reloaded or not returned to yet. Interrupted checks leave the last saved stage. The optional worker is released after the resume probe, plugin unload or 15 minutes.

## Rebuild

Use a disposable workspace. The source bundle contains `obsidian-git/` at the 2.45.0 tag plus this experiment, `release/` with the official JS build, a source tarball with libgit2 build inputs, and the compiled reference engine. From the package root, with Python 3.10+ and Git installed, run

```sh
set -e
lab=obsidian-git/experiments/mobile-sync
tar -xzf libgit2.tar.gz
python3 "$lab/make.py" release engine.js libgit2 out
```

The result is `out/Git Lab 1.1.zip`. ZIP timestamps and the Git index can differ across builds. The generator verifies the release bundle hash. The JS injection uses minified symbols specific to this build.

For a separate checkout of the experiment, obtain the [official 2.45.0 release](https://github.com/Vinzent03/obsidian-git/releases/tag/2.45.0) and extract its `main.js` into `release/`. The expected SHA-256 is `5254eb00e0340bc51040ec35d90bdbb56b0a838d32d107bd259ca9d6a89cefd7`. Obtain [libgit2 v1.9.4](https://github.com/libgit2/libgit2/tree/f7164261c9bc0a7e0ebf767c584e5192810a8b24) in `libgit2/`. To rebuild the engine with CMake, Ninja and an activated Emscripten 4.0.23 SDK, set `SDK_DIR` to its absolute path and run

```sh
set -e
lab=obsidian-git/experiments/mobile-sync
LIBGIT2_DIR="$PWD/libgit2" SDK_DIR="$SDK_DIR" bash "$lab/build.sh"
python3 "$lab/make.py" release "$lab/engine.js" libgit2 out
```

The wrapper adds a read-only measurement of WASM memory capacity when the engine is packaged. The implementation uses buffered requests limited to 16 MiB, a 256 MiB linear memory ceiling, a single branch, and prearranged edits to existing paths. A disposable private mirror may use a hard reset during checkout. Multi-file persistence is not atomic. This is unsuitable for production or personal notes.

## Verify the archive on macOS

Use Node 24, pnpm 11.29.1, Git and an installed Obsidian application. Run only on a trusted, locally generated archive. The driver creates isolated profiles, enables the bundled plugin in them, appends desktop-only instrumentation to the extracted copy, and may take keyboard focus. It requires the official Obsidian 1.16.2 app archive. The driver verifies its hash. Use the same package root as above.

```sh
set -e
lab=obsidian-git/experiments/mobile-sync
cp "$lab"/desktop.mjs "$lab"/package.json "$lab"/pnpm-lock.yaml out/
(cd out && corepack pnpm@11.29.1 install --frozen-lockfile --ignore-scripts)
curl -fL https://github.com/obsidianmd/obsidian-releases/releases/download/v1.16.2/obsidian-1.16.2.asar.gz -o out/app.gz
gzip -dc out/app.gz > out/obsidian-1.16.2.asar
node out/desktop.mjs synthetic
node out/desktop.mjs foreground
node out/desktop.mjs fault
node out/desktop.mjs storage
node out/desktop.mjs corrupt
node out/desktop.mjs existing
```

`synthetic` clicks the modal buttons and dispatches synthetic visibility changes. `foreground` starts via the command palette action and checks that the absence of an app switch is reported. `fault` deliberately breaks the worker in the extracted profile and verifies that the partial JS report survives. The storage, corrupt and existing cases respectively inject a permission error, simulate a truncated read, and check that a pre-existing repository is left untouched. Synthetic events cannot reproduce OS suspension on a phone.

The upstream plugin's MIT license is in `obsidian-git/LICENSE`. The libgit2 source bundle includes COPYING, AUTHORS and the bundled dependency notices.
