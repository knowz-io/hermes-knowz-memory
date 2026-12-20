**Finish setup** in a private local Hermes profile with the standalone Knowz CLI on PATH.

Run `hermes memory setup knowz-memory` to test recall and switch off both built-in stores. Your original files stay intact. Start a new session after setup.

Preview optional import with `hermes knowz-memory migrate`. Restore previous settings with `hermes knowz-memory restore` before removing the plugin.

Run `hermes knowz-memory stats` to inspect local indexing. MiniLM and one-way mirroring to Knowz Platform Cloud are optional. See README before enabling either. Use `hermes knowz-memory cloud status` to inspect pending changes.

The optional cloud mirror only sends new notes by default. Model reads of the connected vault require a separate `--allow-search` choice. Check processing with `hermes knowz-memory cloud insights LOCAL_NOTE_ID`. Sequences are terminal-only and default to dry runs.
