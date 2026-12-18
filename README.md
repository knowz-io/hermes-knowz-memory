# Knowz Memory for Hermes Agent

Give Hermes a local notebook it can search across conversations. Save a preference or a project decision once, then ask about it in a new session. Knowz stores short notes in a separate SQLite database for each Hermes profile. No Knowz account, server or cloud sync is required.

**Use a private local profile.** Setup replaces Hermes's two built-in long-term memory stores for this profile. It keeps the original files and leaves chat history alone. Shared channels, scheduled jobs and subagents cannot use the provider. They also lose built-in memory if they share this profile.

## Install

Use Hermes Agent 1.0.6 or later on macOS or Linux, Git, and the [standalone Knowz CLI](https://github.com/knowz-io/knowz-cli/releases/tag/v0.5.19) on the Hermes process's PATH. Check `knowz --version`. The plugin uses the SQLite and indexing libraries shipped with that CLI. Wrappers and npm installations with a different layout may be incompatible.

Check the target profile with `hermes config path`. With a built-in memory profile, run

```sh
hermes plugins install knowz-io/hermes-knowz-memory --no-enable
hermes memory setup knowz-memory
```

The first command installs the plugin without selecting it. The second tests a synthetic save and recall, records the previous memory settings, selects Knowz and disables both native stores. Keep the memory toolset enabled. Run `hermes memory status` to confirm Knowz is active and the native stores are disabled.

**For local-only inference**, choose a local tool-calling model in Hermes and review your fallback providers, auxiliary models and logging. Recalled text goes to the configured model. A remote model can receive it.

## Update an existing installation

Version 0.2.2 fixes private Desktop and interactive terminal sessions on Hermes 1.0.6. Check the profile with `hermes config path` and confirm `hermes memory status` already shows Knowz as active. For a direct Git install that tracks the default branch, run `hermes plugins update knowz-memory`. If you installed with `--ref`, use the exact upgrade command in the [release notes](https://github.com/knowz-io/hermes-knowz-memory/releases/latest). Hermes holds those installations at the selected commit until you move the pin.

Restart your Hermes host when idle. Run `hermes memory status` and `hermes knowz-memory check` and test in a new chat in the interface you use. The update keeps the profile database and previous settings. No migration or uninstall is needed.

## Try it

1. Start a fresh session and say “Remember that Project Starfruit ships on Wednesday.” Look for a successful save.
2. Start another session and ask “When does Project Starfruit ship?”
3. Say “The Starfruit schedule changed to Friday. Correct that memory.” You can also ask Hermes to forget the test note.

Hermes chooses when to call the four tools. The provider never stores whole conversations automatically.

| Tool | What it does |
| --- | --- |
| `knowz_remember` | Save a fact or a user preference of up to 1,000 characters. Exact duplicates within a category reuse their ID. |
| `knowz_recall` | Search local notes using full-text and vector search. Returns up to ten results. |
| `knowz_correct` | Update a note by ID if its previous text still matches. |
| `knowz_forget` | Delete a note and its index entries after the same check. |

### What reaches the model

For a nontrivial turn, the provider adds up to four whole notes. Project facts need a text match for automatic recall. User preferences can fill the remaining slots even on unrelated questions. Reserve that category for information you want available across conversations. Explicit search can also return weak vector-only matches. Confirm the note matches your question before relying on it.

Each note is one chunk, up to 1,000 characters. The plugin does not split documents or build a knowledge graph. With standalone Knowz CLI 0.5.19, hybrid retrieval combines SQLite FTS5 with 384-dimensional vectors made by hashing words and character trigrams. This offline method favors similar wording and spelling. It does not run a learned semantic embedding model.

## Bring your existing notes

Native notes stay on disk. Knowz can copy them from the active profile's `memories/MEMORY.md` and `memories/USER.md`. Review those files locally before importing. Preview eligibility without printing the text with

```sh
hermes knowz-memory migrate
```

To copy **all eligible entries**, run `hermes knowz-memory migrate --apply`. Entries over 1,000 characters or flagged by the filters are skipped. Check the report for skipped entries. Reimporting old notes can restore facts you later changed or forgot.

## Undo setup and uninstall

Restore first. Removing the provider alone can leave native memory disabled.

```sh
hermes knowz-memory restore
hermes plugins remove knowz-memory
hermes memory status
```

Start a new session. Restore changes only the three memory settings saved at setup. Newly learned facts stay in the Knowz database and are not copied back to the native files. If you removed the plugin first, reinstall it with `--no-enable` and run setup again to recover the saved settings. For the separate managed ZIP use `python3 setup_memory.py uninstall` from the extracted folder.

## Troubleshooting

- Run `hermes knowz-memory check` for a disposable storage test that simulates CLI, Desktop and TUI recall. Restart the process hosting Hermes after an update, then test a save in the interface you use.
- If you see “Knowz memory unavailable in this context”, stop and check the session. Only primary private local chats are supported. Hermes 1.0.6 reports GUI sessions as `desktop` and interactive terminals as `tui`. Plugin v0.2.1 omitted those platform names. Check for existing notes before retrying. Never work around a rejection by writing through the terminal or editing the database.
- If another external provider is active, resolve that selection before setup. If you selected Knowz during installation, restore clears the Knowz selection and reinstates the native flags from setup. Hermes cannot recover a previous provider it already replaced.
- When `memory.write_approval` is enabled, setup and writes stop. Hermes's built-in approval queue does not stage external provider writes. Keep your policy in place.
- If your plugin isolation policy blocks provider CLI commands, keep that policy. For an emergency return to the default built-in stores, run `hermes config set memory.memory_enabled true`, `hermes config set memory.user_profile_enabled true` and `hermes config unset memory.provider`. These defaults may differ from your previous settings.

## Data and permissions

The plugin runs a local Node helper with the Knowz CLI's offline libraries. It passes text over standard input. It writes an **unencrypted** database at `$HERMES_HOME/knowz-memory/memory.db` and a settings backup beside it. Protect the profile and its backups. Do not point sync jobs or other writers at this database.

The plugin makes no network requests, collects no telemetry and starts no background service. Other Hermes tools can have their own access to files and the network. Filters catch some sensitive text and malicious instructions. Review notes and avoid saving secrets. Deleting a note cannot erase prior conversations, model context or backups.

[Knowz CLI](https://github.com/knowz-io/knowz-cli) · [Report a problem](https://github.com/knowz-io/hermes-knowz-memory/issues) · [MIT license](https://github.com/knowz-io/hermes-knowz-memory/blob/main/LICENSE)
