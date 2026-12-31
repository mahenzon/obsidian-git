# Historical proposal for Obsidian Git mobile

This note describes the initial standalone experiment. The [current backend](../../wasm/README.md) implements a later design.

[Issue #572](https://github.com/Vinzent03/obsidian-git/issues/572) · [Earlier replacement PR](https://github.com/Vinzent03/obsidian-git/pull/1163) · [Mobile filesystem improvements](https://github.com/Vinzent03/obsidian-git/pull/1247)

## First upstream change

**Suggested title** — Avoid redundant Source Control refreshes after editing a tracked note on mobile

Start by measuring how many full checks follow one edit with Source Control open. A display refresh can reuse an in-flight full status result when the repository and observed files have stayed unchanged. Record a generation for vault changes, index writes, branch changes, operations and app visibility. If it changes while a read is in flight, drop that result and schedule a fresh one. Keep explicit user refresh, staging, commit and sync on the full authoritative path. Leave native desktop behavior unchanged.

Only consider updating one row early if phone measurements justify the added state. Retain all other rows from a verified baseline. Limit the shortcut to a known tracked file without staged or conflicted state. Fall back on uncertain index or HEAD state, a second edit, external edits, creates, deletes, renames, repository changes and resume. Reconcile against a full status scan. A single-path result cannot represent the vault or reliably describe partial staging.

Before submitting, measure command time and time to the first correct row separately. Cover changes during a pending scan, edits in two folders, partial staging, conflicts, app resume and a closed Source Control pane. Compare every final row and command target against a fresh full status. Existing upstream optimizations make an actual reduction in full scans a prerequisite for the change.

## Experimental backend on the fork

Keep the WASM implementation in the isolated lab while collecting device evidence. A follow-up branch could prototype a mobile-only opt-in backend. The existing JS manager remains the default. Review file ownership, mirror invalidation, recovery after interrupted writes, authentication, large media and conflict handling first. Never switch engines halfway through a write. Rebase can be proposed independently once backup, pause, abort and conflict resolution are tested in the same integration.

The lab branch contains test tooling only. It does not install a new backend in a user's vault. Its single-branch assumptions and reconstruction of a known-clean index must never be applied to an arbitrary repository.
