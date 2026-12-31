# Git Live 2.5

Open this as a fresh, disposable mobile vault. Use the folder that contains this note and the hidden `.obsidian` directory. Keep all personal notes and credentials out of the three sample folders.

## Prepare

1. Allow community plugins and enable **Git Live**. Leave **Git** off until Git Live enables it. Wait for all 9,000 sample notes to be indexed. Each of the three folders contains 3,000 notes.
2. Tap **Prepare vault**. Git Live creates the local checkouts, verifies the files it writes, enables the bundled Git plugin and keeps automatic sync off.
3. Tap **Open Git settings** → **Identity** → **Git server password or access token**. Select a device secret containing a short-lived GitHub fine-grained token with **Contents** read and write access only to the test repository. The username is already set. Keep the sample Git author unchanged. Never paste the token into a note or report.

## Run once

Close settings. In the command palette select **Git Live: Run live checks**, then tap **Run live checks**. Leave Obsidian in the foreground until the checks finish. Avoid editing the samples, changing settings or running manual Git commands.

Git Live runs the actual plugin with both backends. It checks matching edits, incoming files, merge histories and attachments. A third checkout tests conflicts, rebase and recovery locally. The two public pushes contain generated commits on **live-wasm** and **live-js**. Commit timestamps and time zone offsets are public. The report stays outside the repositories.

## Check the result

- After both pushes are confirmed, close Obsidian completely. Reopen this vault and tap **Check reopen**.
- Send the complete **Git Live report.md** from the vault root, even if a check stopped. Leave the report unchanged during testing. The command **Git Live: Open report** opens it.
- A timeout can follow a successful server write. Retry only when the helper explicitly offers a retry after an early failure. Never retry a push manually. Keep the repository available for verification and revoke the test token when done.
