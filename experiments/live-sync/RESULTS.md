# Mobile backend regression measurements

These are desktop measurements of the mobile WASM backend in Obsidian 1.16.2 on macOS. The baseline uses [2fef57f](https://github.com/mahenzon/obsidian-git/commit/2fef57f87ecf2f95dd035b480d3b7e960136a980). The candidate uses [8a81ab2](https://github.com/mahenzon/obsidian-git/commit/8a81ab2db542cf52dce3ec8b8c6d0b0eb62e245d). Both use the same libgit2 1.9.4 build. The separate [Git Live 2.5 experiment](README.md) compares JS with WASM.

## Results

Three fresh profiles per version, each with a separate local Git server. Run order was baseline, candidate, candidate, baseline, baseline, candidate. Times in this table are medians in milliseconds.

| Check | Baseline | Candidate |
| --- | ---: | ---: |
| Initial verified status | 341.4 | 363.5 |
| Two expected conflicts and post-conflict checks | 779.2 | 334.0 |
| Sum of the 11 timed steps | 2,057.7 | 1,593.5 |
| Separate reopen verification | 382.3 | 381.6 |
| Worktree reads across 11 steps | 9,029 | 3,023 |
| Worktree reads after the two conflicts | 6,008 | 2 |
| Worktree reads on forced reopen audit | 3,004 | 3,004 |
| Production main.js, bytes | 1,562,025 | 1,527,721 |

An expected merge or rebase conflict now discards the worker before any journal write and preserves existing file verification. Each following status read one uncached file instead of all 3,004. Both versions recorded ten journal writes, a 16 MiB WASM linear memory capacity and zero pending checks at completion. The linear memory figure excludes the JS heap, file buffers and worker filesystem.

The main benefit appears in the deliberately conflict-heavy case. Initial status was slower in the candidate median, with overlapping ranges of 333.1–391.7 ms and 313.7–391.3 ms. No consistent cold-start or reopen speedup was established. These results cannot predict phone latency or ordinary sync frequency.

## Observations in run order

| Build | Initial status | Conflicts | Sum | Reopen |
| --- | ---: | ---: | ---: | ---: |
| Baseline | 391.7 | 769.1 | 2,057.7 | 371.7 |
| Candidate | 313.7 | 334.0 | 1,553.9 | 381.6 |
| Candidate | 363.5 | 319.8 | 1,593.5 | 372.6 |
| Baseline | 333.1 | 779.2 | 2,016.1 | 382.3 |
| Baseline | 341.4 | 806.3 | 2,088.2 | 386.8 |
| Candidate | 391.3 | 406.8 | 1,812.8 | 428.6 |

## Reproduction

1. Build both regular production plugins following the [WASM instructions](../../wasm/README.md). Use one toolchain and the same generated engine for both. Keep each main.js separately.
2. Use the **2fef57f** version of the Git Live 2.4 generator, packager and desktop driver for both runs. Its single-checkout workload differs from the later 2.5 comparison. Follow that version’s local build instructions and skip the remote push commands. The local driver routes transport to an authenticated loopback server.
3. Build one vault and copy it twice. In each copy replace only `Git Live 2.4/.obsidian/plugins/obsidian-git/main.js` with the respective production build. Preserve the archive directory structure and hidden files.
4. Run `node desktop.mjs KIT_DIRECTORY FIXTURE_DIRECTORY local` for each trial, using the order above. Each run creates a fresh profile. In the driver output directory the `first` and `second` files hold the step timings and metrics. For phase-level read counts, record the difference in `git.gitManager.metrics.reads` before and after each status request. This instrumentation stays outside production.
5. Check native Git integrity, expected trees and successful restart on every run. Sum the first 11 steps per trial before taking medians. Reopen is measured separately. Time for user interaction, writing the report between steps and relaunching the application is excluded.
