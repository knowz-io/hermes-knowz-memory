// Use only the offline SDK shipped by the installed CLI. No profile credentials or sync.
import {
  buildGraph,
  canonical,
  digest,
  encode,
  fact,
  retrieve,
  split,
} from "./retrieval.mjs";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

process.umask(0o077);
const sdk = pathToFileURL(process.argv[2] + "/");
const { SqliteStore, contentHash } = await import(
  new URL("local-store/dist/local-only.js", sdk)
);
const { TreeSitterIndexer } = await import(
  new URL("indexer/dist/index.js", sdk)
);
const indexer = new TreeSitterIndexer();
const store = new SqliteStore("memory.db", indexer.dim);
const vaultId = "bec12ef8-40d4-4fce-8da9-8584f36ac348"; // Each profile owns a separate database.
const owned = (item) =>
  item?.vaultId === vaultId &&
  item.tags.includes("hermes") &&
  ["memory", "user"].includes(item.title);
const view = ({ id, title, content }) => ({ id, target: title, content });

const db = store.db;
const list = async () => (await store.listItems({ vaultId })).filter(owned);
async function index(notes, mode) {
  const groups = notes.map(split);
  const vectors = encode(
    groups.flat().map((c) => c.text),
    mode,
    indexer,
  );
  let i = 0;
  for (const [n, parts] of groups.entries()) {
    await store.putChunks(
      notes[n].id,
      parts,
      vectors.slice(i, i + parts.length),
    );
    i += parts.length;
  }
}
async function rebuild(notes, mode) {
  if (!notes.length && mode === "minilm") encode(["check"], mode, indexer);
  for (let n = 0; n < notes.length; n += 50)
    await index(notes.slice(n, n + 50), mode);
  await buildGraph(store, vaultId, notes);
  db.prepare("INSERT OR REPLACE INTO hermes_meta VALUES('encoder',?)").run(
    mode,
  );
}
function queue(id, op, newNote = false) {
  // Opaque IDs only. The sync worker reads the latest content under a separate lock.
  const config = db
    .prepare("SELECT enabled FROM hermes_cloud WHERE singleton=1")
    .get();
  if (!config) return false;
  const record = db.prepare("SELECT * FROM hermes_queue WHERE id=?").get(id);
  if ((!newNote || !config.enabled) && !record) return false;
  db.prepare(
    `INSERT INTO hermes_queue(id,op,generation) VALUES (?,?,1)
 ON CONFLICT(id) DO UPDATE SET op=excluded.op,generation=generation+1`,
  ).run(id, op);
  return !!config.enabled;
}
async function run({
  action,
  query,
  id,
  previous,
  content,
  target,
  encoder,
  localImport,
}) {
  let mode = db
    .prepare("SELECT value FROM hermes_meta WHERE key='encoder'")
    .get()?.value;
  if (!mode) {
    mode = "hash";
    await rebuild(await list(), mode);
  }
  if (action === "check")
    return {
      ready: true,
      pending: !!db
        .prepare(
          "SELECT 1 FROM hermes_queue q JOIN hermes_cloud c ON c.singleton=1 WHERE c.enabled=1 AND q.op!='done' LIMIT 1",
        )
        .get(),
    };
  if (action === "reindex") {
    const notes = await list();
    await rebuild(notes, encoder ?? mode);
    return { indexed: notes.length, encoder: encoder ?? mode };
  }
  if (action === "probe") {
    encode(["test"], mode, indexer);
    return { encoder: mode };
  }
  if (action === "stats") {
    const count = (table) =>
      db.prepare("SELECT count(*) n FROM " + table).get().n;
    return {
      items: (await list()).length,
      chunks: count("chunks"),
      nodes: count("graph_nodes"),
      edges: count("graph_edges"),
      revisions: count("hermes_revisions"),
      encoder: mode,
    };
  }
  if (["recall", "prefetch", "explain"].includes(action)) {
    const out = await retrieve(
      store,
      vaultId,
      query,
      mode,
      indexer,
      action === "recall",
    );
    if (action === "prefetch")
      return {
        items: out.items.map(({ id, target, content }) => ({
          id,
          target,
          content,
        })),
      };
    return out;
  }
  if (action === "graph") {
    const nodeRows = db
      .prepare("SELECT id,name,data_json FROM graph_nodes WHERE vault_id=?")
      .all(vaultId);
    const all = db
      .prepare("SELECT from_id,to_id FROM graph_edges WHERE vault_id=?")
      .all(vaultId);
    const nodes = nodeRows
      .filter((v) => canonical(v.name).includes(canonical(query)))
      .slice(0, 30);
    const hits = new Set(nodes.map((n) => n.id));
    const edges = all
      .filter((e) => hits.has(e.from_id) || hits.has(e.to_id))
      .slice(0, 100);
    const ids = new Set(edges.flatMap((e) => [e.from_id, e.to_id]));
    return {
      nodes: nodeRows
        .filter((n) => ids.has(n.id) || hits.has(n.id))
        .map((n) => ({
          id: n.id,
          name: n.name,
          type: JSON.parse(n.data_json).declarationKind,
        })),
      edges,
    };
  }
  if (!["remember", "correct", "forget"].includes(action))
    throw Error("Unknown action");
  let old;
  if (action !== "remember") {
    old = await store.getItem(id);
    if (!owned(old) || old.content !== previous)
      return { error: "Missing or changed memory. Recall again." };
    if (action === "forget") {
      await store.deleteItem(id);
      db.prepare("DELETE FROM hermes_revisions WHERE id=?").run(id);
      await buildGraph(store, vaultId, await list());
      return { forgotten: id, queued: queue(id, "delete") };
    }
    target = old.title;
  }
  const peers = (await list()).filter((i) => i.title === target && i.id !== id);
  const duplicate = peers.find(
    (i) => canonical(i.content) === canonical(content),
  );
  if (duplicate)
    return action === "remember"
      ? { ...view(duplicate), duplicate: true }
      : { error: "That memory already exists." };
  const f = fact(content);
  const clash =
    f &&
    peers.find((i) => {
      const prior = fact(i.content);
      return prior?.slot === f.slot && prior.value !== f.value;
    });
  if (clash)
    return {
      error:
        "Potential conflict. Recall the note. Confirm which fact is current before correcting it.",
      conflict_id: clash.id,
    };
  const tags = ["hermes", target],
    hash = contentHash(content, target, tags);
  const item = {
    id: id ?? randomUUID(),
    vaultId,
    tags,
    title: target,
    type: "Note",
    content,
    contentHash: hash,
    updatedAt: new Date().toISOString(),
    syncState: "new",
  };
  if (old?.content === content) return view(old);
  await store.upsertItem(item);
  await index([item], mode);
  await buildGraph(store, vaultId, await list());
  if (old)
    db.prepare(
      "INSERT INTO hermes_revisions(id,prior,replacement,changed_at) VALUES(?,?,?,?)",
    ).run(id, digest(old.content), digest(content), item.updatedAt);
  return { ...view(item), queued: queue(item.id, "put", !old && !localImport) };
}
await store.init();
try {
  db.exec(`BEGIN IMMEDIATE;
 CREATE TABLE IF NOT EXISTS hermes_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS hermes_revisions(id TEXT, prior TEXT, replacement TEXT, changed_at TEXT);
 CREATE TABLE IF NOT EXISTS hermes_cloud(singleton INTEGER PRIMARY KEY CHECK(singleton=1),enabled INTEGER,profile TEXT,vault TEXT,scope TEXT);
 CREATE TABLE IF NOT EXISTS hermes_queue(id TEXT PRIMARY KEY,op TEXT,generation INTEGER,remote TEXT,last_hash TEXT,attempt_hash TEXT,problem TEXT);
 `);
  const result = await run(JSON.parse(readFileSync(0, "utf8")));
  db.exec("COMMIT");
  console.log(JSON.stringify(result));
} catch (error) {
  if (db.inTransaction) db.exec("ROLLBACK");
  throw error;
} finally {
  await store.close();
}
