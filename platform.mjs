// Read-only Platform bridge. Use the installed CLI's endpoint-bound credential
// store and HTTP client. Never put a query, document or credential in argv.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { canonical, evidence, split } from "./retrieval.mjs";
const sdk = pathToFileURL(process.argv[2] + "/");
const { profile, vault, api, operation, query, id } = JSON.parse(
  readFileSync(0, "utf8"),
);
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/;
if (
  !uuid.test(vault) ||
  !profile ||
  profile === "default" ||
  (api !== "https://api.knowz.io" && !/^http:\/\/127\.0\.0\.1:\d+$/.test(api))
)
  throw Error("Invalid destination");
const { createAuthState } = await import(new URL("core/dist/auth.js", sdk));
const clientUrl = new URL("api-client/dist/index.js", sdk);
const { createApiClient } = await import(clientUrl);
const { z } = createRequire(clientUrl)("zod");
const state = await createAuthState({ profileFlag: profile, apiUrlFlag: api });
if (
  state.profile !== profile ||
  state.apiUrl !== api ||
  state.apiDialect !== "platform"
)
  throw Error("Profile mismatch");
const header = await state.getAuthHeader();
if (!header) throw Error("Login required");
const client = createApiClient({
  baseUrl: api,
  auth: () => header,
  dialect: "platform",
  timeoutMs: 9500,
  retries: 0,
});
async function scoped(key) {
  if (!uuid.test(key)) throw Error("Invalid identifier");
  const k = await client.knowledge.get(key);
  if (
    k.vaultId !== vault ||
    k.id !== key ||
    k.isEncrypted ||
    k.pendingPostEnrichmentEncrypt
  )
    throw Error("Outside scope");
  return k;
}
function entityLinks(entities) {
  const links = [];
  for (const kind of ["persons", "locations", "events", "customEntities"]) {
    for (const e of (entities?.[kind] ?? []).slice(0, 12)) {
      if (uuid.test(e?.id) && typeof e.name === "string")
        links.push({ type: kind, id: e.id, name: e.name.slice(0, 120) });
    }
  }
  return links;
}
async function enrich(k) {
  const root = "/api/v1/knowledge/" + k.id;
  const parts = await Promise.allSettled([
    client.knowledge.status(k.id),
    client.request({
      method: "GET",
      path: root + "/entities",
      schema: z.object({}).passthrough(),
      retries: 0,
    }),
    client.request({
      method: "GET",
      path: root + "/extractions",
      schema: z.array(z.unknown()),
      retries: 0,
    }),
    client.request({
      method: "GET",
      path: root + "/enrichment-timeline",
      schema: z.object({}).passthrough(),
      retries: 0,
    }),
  ]);
  const [status, entities, extractions, timeline] = parts.map((r) => r.value);
  const links = entityLinks(entities);
  const stages =
    timeline?.knowledgeId === k.id
      ? (timeline.events ?? [])
          .slice(-20)
          .map((e) => ({ stage: e.stage, success: e.success }))
      : [];
  const fields = [];
  for (const x of extractions ?? []) {
    if (
      x?.isValid !== true ||
      typeof x.extractedJson !== "string" ||
      x.extractedJson.length > 4096 ||
      fields.length >= 4
    )
      continue;
    try {
      fields.push({
        schema: x.schemaName,
        fields: JSON.parse(x.extractedJson),
      });
    } catch {
      continue;
    }
  }
  const fresh = await scoped(k.id);
  if (
    fresh.version !== k.version ||
    fresh.content !== k.content ||
    fresh.updatedAt !== k.updatedAt
  )
    throw Error("Changed during read");
  return {
    id: k.id,
    vaultId: vault,
    tags: fresh.tags,
    content: k.content,
    summary: fresh.aiSummary || fresh.summary,
    status: status?.id === k.id ? status.enrichmentStatus : "unavailable",
    chunks: status?.id === k.id ? status.chunkCount : undefined,
    entities: links,
    extractions: fields,
    stages,
    unavailable: ["status", "entities", "extractions", "timeline"].filter(
      (_, n) => parts[n].status !== "fulfilled",
    ),
  };
}
function bestPassage(k, query, required) {
  const text = k.content.slice(0, 48000);
  if (text.length <= 1600) return text;
  const words = [
    ...new Set(canonical(query).match(/[\p{L}\p{N}_-]{3,}/gu) ?? []),
  ].slice(0, 24);
  let best = "",
    weight = -1;
  for (const chunk of split({ id: k.id, content: text })) {
    const body = canonical(chunk.text);
    const score =
      required.hits(chunk.text) * 30 +
      words.filter((w) => body.includes(w)).length;
    if (score > weight) {
      best = chunk.text;
      weight = score;
    }
  }
  return best;
}
async function search() {
  const required = evidence(query);
  if (!required) return { items: [], reason: "invalid evidence" };
  const results = await Promise.allSettled([
    client
      .request({
        method: "POST",
        path: "/api/v1/knowledge/search",
        retries: 0,
        body: {
          query,
          vaultId: vault,
          includeDescendants: false,
          includeVector: true,
          pageNumber: 1,
          pageSize: 20,
        },
        schema: z.object({ items: z.array(z.unknown()) }),
      })
      .then((x) => x.items),
    client.search.search({
      q: query,
      vaultId: vault,
      includeChildren: false,
      limit: 20,
    }),
  ]);
  if (results.every((r) => r.status === "rejected"))
    throw Error("Search unavailable");
  // Order both scoped pools before fetching any bodies. A complete title
  // match can displace weaker matches ranked highly by both search paths.
  const phrase = canonical(query).replace(/^["`]|["`]$/g, "");
  const candidates = new Map();
  for (const [n, pool] of results.entries()) {
    const seen = new Set();
    for (const [rank, hit] of (pool.value ?? []).entries()) {
      const key = hit?.knowledgeId ?? hit?.id;
      if (hit?.vaultId !== vault || !uuid.test(key) || seen.has(key)) continue;
      seen.add(key);
      const item = candidates.get(key) ?? { id: key, score: 0, reasons: [] };
      if (
        !candidates.has(key) &&
        phrase &&
        canonical(hit.title ?? "") === phrase
      ) {
        item.score += 1 / 50;
        item.reasons.push("exact title");
      }
      item.score += 1 / (61 + rank);
      item.reasons.push(n ? "platform lexical" : "platform hybrid");
      candidates.set(key, item);
    }
  }
  const ranked = [...candidates.values()]
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .slice(0, 10);
  const items = [];
  let failed = false;
  for (let i = 0; i < ranked.length && items.length < 5; i += 5) {
    const batch = await Promise.allSettled(
      ranked.slice(i, i + 5).map(async (hit) => {
        const k = await scoped(hit.id);
        if (
          !k.content ||
          required.hits(k.title + "\n" + k.content) !== required.required
        )
          return;
        let entities;
        if (operation === "graph") {
          const data = await client.request({
            method: "GET",
            path: "/api/v1/knowledge/" + k.id + "/entities",
            schema: z.object({}).passthrough(),
            retries: 0,
          });
          const fresh = await scoped(k.id);
          if (
            fresh.version !== k.version ||
            fresh.updatedAt !== k.updatedAt ||
            fresh.content !== k.content
          )
            return;
          entities = entityLinks(data);
        }
        return {
          ...hit,
          entities,
          title: k.title,
          content: k.content.slice(0, 12000),
          excerpt: bestPassage(k, query, required),
          tags: k.tags,
          summary: k.aiSummary || k.summary,
          vaultId: vault,
        };
      }),
    );
    for (const result of batch) {
      if (result.value) items.push(result.value);
      if (result.status === "rejected") failed = true;
    }
  }
  return {
    items: items.slice(0, 5),
    unavailable: [
      ...["hybrid", "lexical"].filter(
        (_, i) => results[i].status === "rejected",
      ),
      ...(failed ? ["detail"] : []),
    ],
  };
}
if (operation === "search" || operation === "graph")
  console.log(JSON.stringify(await search()));
else if (operation === "insights")
  console.log(JSON.stringify(await enrich(await scoped(id))));
else throw Error("Unknown read");
