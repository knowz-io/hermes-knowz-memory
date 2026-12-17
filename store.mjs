// Use only the offline SDK shipped by the installed CLI. No profile credentials or sync.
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

async function run({ action, query, id, previous, content, target }) {
  if (action === "check") return { ready: true };
  if (action === "recall" || action === "prefetch") {
    const hits = await store.hybridSearch(query, indexer.embedQuery(query), {
      vaultId,
      limit: 10,
    });
    // Nearest neighbours alone can be unrelated. Require lexical evidence for automatic recall.
    const items = hits
      .filter(
        (hit) =>
          owned(hit.item) &&
          (action === "recall" || hit.matchSource !== "vector"),
      )
      .map((hit) => hit.item);
    if (action === "prefetch") {
      const preferences = await store.searchFts("user", { vaultId, limit: 10 });
      for (const { item } of preferences) {
        if (
          owned(item) &&
          item.title === "user" &&
          !items.some((i) => i.id === item.id)
        )
          items.push(item);
      }
    }
    return { items: items.map(view) };
  }
  if (!["remember", "correct", "forget"].includes(action))
    throw Error("Unknown action");
  if (action !== "remember") {
    const old = await store.getItem(id);
    if (!owned(old) || old.content !== previous)
      return { error: "Missing or changed memory. Recall again." };
    if (action === "forget") {
      await store.deleteItem(id);
      return { forgotten: id };
    }
    target = old.title;
  }
  const tags = ["hermes", target];
  const hash = contentHash(content, target, tags);
  const duplicate = (await store.listItems({ vaultId })).find(
    (i) => owned(i) && i.contentHash === hash,
  );
  if (duplicate && action === "correct" && duplicate.id !== id)
    return { error: "That memory already exists." };
  const item = {
    id: id ?? duplicate?.id ?? randomUUID(),
    vaultId,
    tags,
    title: target,
    type: "Note",
    content,
    contentHash: hash,
    updatedAt: new Date().toISOString(),
    syncState: "new",
  };
  const vector = indexer.embedQuery(content);
  await store.upsertItem(item);
  await store.putChunks(
    item.id,
    [{ id: item.id, itemId: item.id, ordinal: 0, text: content }],
    [vector],
  );
  return view(item);
}

await store.init();
try {
  console.log(JSON.stringify(await run(JSON.parse(readFileSync(0, "utf8")))));
} finally {
  await store.close();
}
