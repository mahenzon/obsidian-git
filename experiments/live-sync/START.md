# Git Live 2.4

Use only this disposable vault on your phone. The repository is public. Do not put personal content, credentials, or other files in TestRepo. Do not use manual Git commands while the checks run.

1. Enable the bundled **Git Live** community plugin. Wait for indexing, then tap **Prepare vault**. It creates a local checkout, enables the included **Git** plugin and selects WASM for this vault. Automatic sync is off.
2. Tap **Open Git settings** and go to **Identity**. The GitHub username is filled in. Under **Git server password or access token**, create or select a device secret with a short-lived fine-grained GitHub token restricted to the test repository with **Contents** read and write. Leave the sample author unchanged. Never put the token into a note or report.
3. Close settings. Open the command palette and select **Git Live: Run live checks**. Tap **Run live checks**. Leave the app in the foreground. Expect a fast-forward, two generated commits, expected conflicts, rebase and merge, then a public push to **live-phone**. Only this test branch is meant to change.
4. After the push is confirmed, close Obsidian completely. Reopen this vault and tap **Check reopen**. Send **Git Live report.md** from the vault root. The helper does not upload the report. Revoke the test token when done.

If a check stops, keep the vault and send the report even if incomplete. Fix missing credentials and retry only if offered. Do not retry a push manually. A timeout can occur after the server accepted the update. Each successful test uses up its prepared remote branch.
