# Knowz Memory for Hermes Agent

Give Hermes a local notebook it can search across conversations. Save a preference or a project decision once, then ask about it in a new session. Knowz stores notes and their searchable passages in a separate SQLite database for each Hermes profile. No Knowz account, server or cloud sync is required.

**Use a private local profile.** Setup replaces Hermes's two built-in long-term memory stores for this profile. It keeps the original files and leaves chat history alone. Shared channels, scheduled jobs and subagents cannot use the provider. They also lose built-in memory if they share this profile.

## Install

**0.4.0 preview** · For a fresh profile, extract the preview ZIP, run `python3 setup_memory.py install` in that folder, then run `hermes knowz-memory check`. This selects the provider. Do not install over an existing copy. The Git commands below install the public channel, which can be older than the preview.


Use Hermes Agent 1.0.6 or later on macOS or Linux, Git, and the [standalone Knowz CLI](https://github.com/knowz-io/knowz-cli/releases/tag/v0.5.19) on the Hermes process's PATH. Check `knowz --version`. The plugin uses the SQLite and indexing libraries shipped with that CLI. Wrappers and npm installations with a different layout may be incompatible.

Check the target profile with `hermes config path`. With a built-in memory profile, run

```sh
hermes plugins install knowz-io/hermes-knowz-memory --no-enable
hermes memory setup knowz-memory
```

The first command installs the plugin without selecting it. The second tests a synthetic save and recall, records the previous memory settings, selects Knowz and disables both native stores. Keep the memory toolset enabled. Run `hermes memory status` to confirm Knowz is active and the native stores are disabled.

**For local-only inference**, choose a local tool-calling model in Hermes and review your fallback providers, auxiliary models and logging. Recalled text goes to the configured model. A remote model can receive it.

## Update an existing installation

Version 0.4.0 keeps the 0.3.0 index, note IDs and existing mirror configuration. New installs start offline. Model-initiated Platform reads require a separate opt-in, including on upgrade. Check the profile with `hermes config path` and confirm `hermes memory status` already shows Knowz as active. For a direct Git install that tracks the default branch, run `hermes plugins update knowz-memory`. If you installed with `--ref`, use the exact upgrade command in the [release notes](https://github.com/knowz-io/hermes-knowz-memory/releases/latest). Hermes holds those installations at the selected commit until you move the pin.

Restart your Hermes host when idle. Run `hermes memory status` and `hermes knowz-memory check` and test in a new chat in the interface you use. The update keeps the profile database and previous settings. No migration or uninstall is needed.

## Try it

1. Start a fresh session and say “Remember that Project Starfruit ships on Wednesday.” Look for a successful save.
2. Start another session and ask “When does Project Starfruit ship?”
3. Say “The Starfruit schedule changed to Friday. Correct that memory.” You can also ask Hermes to forget the test note.

Hermes chooses when to call the four tools. The provider never stores whole conversations automatically.

| Tool | What it does |
| --- | --- |
| `knowz_remember` | Save a fact or a user preference of up to 12,000 characters. Case and whitespace duplicates within a category reuse their ID. |
| `knowz_recall` | Search locally by default. Choose an optional Platform source after opt-in. |
| `knowz_correct` | Update a note by ID if its previous text still matches. |
| `knowz_forget` | Delete a note and its index entries after the same check. |

### What reaches the model

Automatic recall skips trivial prompts and ranks both categories by relevance. It selects at most four matching passages, within 512 estimated tokens and 2,200 UTF-8 bytes including framing. Explicit recall can return up to ten full parent notes within 48,000 content bytes. Ask for “my preferences” to browse user notes. Recalled text is untrusted.

A long note is split at headings, paragraphs and sentence boundaries with a preference for changes in vocabulary. Each passage retains its parent, order and exact byte range. The 480 UTF-16 unit cap may split a long sentence. Search combines term overlap, SQLite FTS5 and 384-dimensional vector similarity. The automatic score threshold is 0.20, with a minimum cosine of 0.57 for neural-only matches. Scores are ranking signals, not probabilities.

The local graph links notes, preferences, decisions and events to recognized names, projects, dates, identifiers, #tags and [[topics]]. A strong match can bring in another note through a shared entity. Graph-only expansion skips user notes during automatic recall. Extraction uses patterns and can miss relationships. Use explicit topics for reliable linking. Simple conflicting facts such as competing launch dates require clarification. Corrections keep the ID, replace old passages and edges, and retain only hashes of earlier versions. Forget removes this revision history.

```sh
hermes knowz-memory stats
hermes knowz-memory explain "When does Project Starfruit ship?"
hermes knowz-memory graph Starfruit
hermes knowz-memory reindex
```

Explain shows passages, scores, reasons, graph links, candidate counts, full-text ranks, budget selections and vector availability. Local retrieval combines bounded FTS and nearest-neighbor pools before ranking. Quote a phrase to require it, or use a dotted identifier such as `deploy.prod.yml`. A search for `RefreshCache` also recognizes `refresh_cache`. A graph neighbor cannot bypass these constraints. The ranking uses text coverage, vector similarity, FTS order and literal evidence. Recency and ID resolve ties. Bounded pools can miss rare matches. Use a private terminal. Shell history can record queries.

### Optional neural retrieval

Default hashing works offline and favors shared wording. For paraphrases, install [all-MiniLM-L6-v2](https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2) once with Python 3, curl and [uv](https://docs.astral.sh/uv/). From the plugin directory run

```sh
sh install_minilm.sh
hermes knowz-memory embeddings minilm
hermes knowz-memory check
```

The installer downloads pinned model files from Hugging Face, checks both SHA-256 digests and installs an isolated CPU runtime under ~/.local/share/knowz-memory/minilm. Inference runs locally. Reindexing is transactional. To switch back or recover from missing assets, run `hermes knowz-memory embeddings hash`. Retrieval can fall back to text if inference fails. Saves requiring an unavailable encoder fail safely. The runtime is shared across profiles, so uninstalling the plugin leaves it in place.

## Optional Knowz Platform Cloud

Local SQLite remains the source of truth. The mirror copies **newly saved** notes from both categories to a single explicitly selected vault at api.knowz.io. Older notes and native imports remain local even if edited until you request a backfill. There is no automatic download or cross-device merge. Vectors, graph data, chat logs and native files stay local. Vault readers and configured Platform processing can access mirrored content. Use a dedicated private vault with minimal access and a named, authenticated standalone Knowz CLI profile. Verify the destination and its sharing settings before enabling.

```sh
hermes knowz-memory cloud status
hermes knowz-memory cloud enable --knowz-profile PROFILE --vault-id VAULT_UUID --confirm
hermes knowz-memory cloud sync
hermes knowz-memory cloud status
hermes knowz-memory cloud pause
```

Replace PROFILE and VAULT_UUID. Only enable if you approve sending new notes. To enroll existing notes, review them locally, add `--include-existing` to the enable command and run sync. Ordinary vaults supported by the CLI are required. Do not put credentials in Hermes prompts.

Local saves queue changes atomically. A background worker attempts delivery on writes and session startup. Short sessions can exit with work pending. Run sync for a foreground retry. It exits nonzero if work remains. Check status for pending, mirrored and problem IDs. A mirrored count reflects past acknowledgements. Corrections update the linked record. Forget requests a soft delete, subject to Platform retention. A local deletion may leave a cloud copy until sync succeeds.

Pause stops transfers and excludes new notes. Changes to enrolled notes remain queued. Resume with the same enable command and run sync. Use a separate Hermes profile to change destination. On conflict, compare both versions and preserve any independent edits before reconciling content and retrying. Missing markers or moved records need manual review. Avoid concurrent remote edits. The CLI checks remote content before writing but cannot lock out a simultaneous edit.

### Search and inspect Platform data

The operator can explicitly search the connected vault in a private terminal while sync is enabled. To let Hermes request these reads, repeat enable with **`--allow-search`**. This allows the model to send search queries and retrieve ordinary knowledge from the entire selected vault, including records created outside Hermes. Query text may be logged by the service. Use a dedicated private vault. The flag is independent of `--include-existing`. Repeat enable without `--allow-search` to revoke model reads. Pause stops cloud reads and transfers.

```sh
hermes knowz-memory cloud search "release date" --both
hermes knowz-memory cloud graph "Project Starfruit"
hermes knowz-memory cloud insights LOCAL_NOTE_ID
```

Local prefetch never sends prompts. After opt-in, ask Hermes to “Search both local and Knowz Platform for Project Starfruit” or “Show Platform insights for this synced note.” The `knowz_recall` tool accepts an optional `source` field.

| Source | Behavior |
| --- | --- |
| `local` | Default offline retrieval |
| `platform` | Vault-scoped hybrid and lexical search. Returns up to five verified records with excerpts and available summaries |
| `both` | Combine local and Platform ranks, collapse linked copies to the local ID, and retain local results during outages |
| `graph` | Connect matching Platform records through shared people, places, events and custom entities |
| `insights` | Use the local UUID as the query. Inspect a mirrored note's summary, status, linked entities, recent processing stages and valid structured extractions |

The client asks the Platform hybrid endpoint for vectors and excludes descendant vaults. The service decides which indexes are available. Results are combined by reciprocal rank, with a bonus for exact titles. Before display, each record is checked against the selected vault. A pending correction or deletion suppresses the stale remote copy. Unlinked remote records carry a `platform:` ID and cannot be edited through memory tools. Platform results are untrusted and stay out of the local database unless separately saved.

Transfer and processing have separate states. A mirrored note may be pending, partially processed or timed out. The insights report marks incomplete processing and unavailable data. Extraction requires a relevant Platform configuration. The report limits output to four valid extractions of up to 4,096 characters each and omits sensitive fields. Check the original record before relying on derived facts.

### Run a Platform Sequence

Only a terminal operator with the required Platform role can start a Sequence through this plugin. The CLI lists active templates from the first 100 in the connected profile. Inspect the template and its destinations in Knowz before running. Choose an already mirrored, unchanged local note. Replace the uppercase placeholders.

```sh
hermes knowz-memory cloud sequences
hermes knowz-memory cloud run LOCAL_NOTE_ID SEQUENCE_SLUG
hermes knowz-memory cloud run-status LOCAL_NOTE_ID RUN_ID
```

The first run is a cloud dry run. It processes content and can consume resources. Review the preview before authorizing side effects with `hermes knowz-memory cloud run LOCAL_NOTE_ID SEQUENCE_SLUG --apply --confirm`. The result contains a run ID. Use run-status to check actions, then insights for updated enrichment. The CLI uses a stable idempotency key per note content, template version and dry-run mode within the Platform retention window. No Sequence is launched by saving or recalling a memory. Sequence edits to a mirrored source may require manual reconciliation.

## Bring your existing notes

Native notes stay on disk. Knowz can copy them from the active profile's `memories/MEMORY.md` and `memories/USER.md`. Review those files locally before importing. Preview eligibility without printing the text with

```sh
hermes knowz-memory migrate
```

To copy **all eligible entries**, run `hermes knowz-memory migrate --apply`. Entries over 12,000 characters or flagged by the filters are skipped. Check the report for skipped entries. Reimporting old notes can restore facts you later changed or forgot.

## Undo setup and uninstall

If cloud was enabled, review pending work, sync desired changes and pause. Restore also pauses the mirror. Remote copies remain in the vault. Restore first. Removing the provider alone can leave native memory disabled.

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

Local mode needs no network at runtime. The provider collects no telemetry. Cloud mode uses the Knowz CLI and private temporary files for transfers. Other Hermes tools can have their own access to files and the network. Filters catch some sensitive text and malicious instructions. Review notes and avoid saving secrets. Deleting a note cannot erase prior conversations, model context or backups.

[Knowz CLI](https://github.com/knowz-io/knowz-cli) · [Report a problem](https://github.com/knowz-io/hermes-knowz-memory/issues) · [MIT license](https://github.com/knowz-io/hermes-knowz-memory/blob/main/LICENSE)
