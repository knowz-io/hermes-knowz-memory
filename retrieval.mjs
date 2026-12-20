import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const digest = (t) => createHash("sha256").update(t).digest("hex");
export const canonical = (t) =>
  t.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
const stop = new Set(
  "who what where when which how why the this that these those will would should about does from with for have are was were can has any and into its our your you their please tell show give using use did want get project projects some they more than like remember recall notes memory let only give just here there".split(
    " ",
  ),
);
const terms = (s) =>
  new Set(
    (canonical(s).match(/[\p{L}\p{N}][\p{L}\p{N}_-]*/gu) ?? [])
      .filter((t) => !stop.has(t) && (t.length > 2 || /\d|[^a-z]/u.test(t)))
      .map((t) => (t.length > 4 ? t.replace(/s$/, "") : t)),
  );
const overlap = (a, b) => [...a].filter((t) => b.has(t)).length;
export function encode(texts, mode, indexer) {
  if (!texts.length) return [];
  if (mode === "hash") return texts.map((t) => indexer.embedQuery(t));
  if (mode !== "minilm") throw Error("Unsupported encoder");
  const exe = join(
    homedir(),
    ".local/share/knowz-memory/minilm/venv/bin/python",
  );
  const result = spawnSync(
    exe,
    ["-I", "-B", fileURLToPath(new URL("./encoder.py", import.meta.url))],
    {
      input: JSON.stringify(texts),
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      timeout: 60000,
      env: { PATH: process.env.PATH, TOKENIZERS_PARALLELISM: "false" },
    },
  );
  if (result.status !== 0) throw Error("Local MiniLM unavailable");
  const rows = JSON.parse(result.stdout);
  if (
    rows.length !== texts.length ||
    !rows.every((r) => r.length === 384 && r.every(Number.isFinite))
  )
    throw Error("Invalid vectors");
  return rows.map((r) => Float32Array.from(r));
}

// Prefer headings, paragraphs and complete sentences. Keep exact UTF-8 offsets.
export function split(item) {
  const text = item.content,
    parts = [];
  let pos = 0,
    bytes = 0;
  while (pos < text.length) {
    const segment = text.slice(pos, pos + 480);
    let cut = segment.length;
    const boundary = [...segment.matchAll(/\n(?=#{1,6}\s)|\n\s*\n/gu)].find(
      (m) => m.index >= 80,
    );
    if (boundary) cut = boundary.index + boundary[0].length;
    else if (pos + cut < text.length) {
      // At sentence boundaries prefer a change of subject close to the target size.
      let best = -Infinity;
      for (const m of segment.matchAll(
        /[.!?。！？](?:\s+|(?=[^\x00-\x7f]))|\n/gu,
      )) {
        const i = m.index + m[0].length;
        if (i < 165) continue;
        const left = terms(segment.slice(i - 150, i)),
          right = terms(text.slice(pos + i, pos + i + 150));
        const score =
          i / 480 -
          overlap(left, right) / Math.max(1, Math.min(left.size, right.size));
        if (score > best) {
          best = score;
          cut = i;
        }
      }
      if (best === -Infinity && segment.lastIndexOf(" ") > 230)
        cut = segment.lastIndexOf(" ");
    }
    if (/[\uD800-\uDBFF]/.test(segment[cut - 1]) && pos + cut < text.length)
      cut--;
    const raw = text.slice(pos, pos + cut),
      body = raw.trim();
    if (body) {
      const startByte =
        bytes + Buffer.byteLength(raw.slice(0, raw.indexOf(body)));
      parts.push({
        id: item.id + ":" + parts.length,
        itemId: item.id,
        ordinal: parts.length,
        text: body,
        startByte,
        endByte: startByte + Buffer.byteLength(body),
      });
    }
    bytes += Buffer.byteLength(raw);
    pos += cut;
  }
  return parts;
}

export function fact(t) {
  const s = canonical(t).replace(/[.!?]+$/u, "");
  const pair =
    s.match(
      /^(.{2,80}?)\s+(ships? on|launches? on|is due on|is scheduled for|is based in|works at|reports to|is owned by|is|uses|prefers?|=|:)\s+(.{1,150})$/u,
    ) ?? s.match(/^([^:]{2,80})(:)\s*(.{1,150})$/u);
  return pair
    ? { subject: pair[1], slot: pair[1] + " " + pair[2], value: pair[3] }
    : null;
}
function entities(text) {
  const names = new Map();
  function add(name, type) {
    name = name.trim().replace(/\s+/g, " ");
    if (name.length < 2 || name.length > 80 || names.size >= 32) return;
    const key = canonical(name);
    if (!names.has(key)) names.set(key, { name, type });
  }
  for (const m of text.matchAll(/\b\d{4}-\d{2}-\d{2}\b/g)) add(m[0], "date");
  for (const m of text.matchAll(
    /\[\[([^\]\n]{2,80})\]\]|#([\p{L}\p{N}_-]{2,50})/gu,
  ))
    add(m[1] || m[2], "topic");
  for (const m of text.matchAll(
    /\b(\p{Lu}[\p{L}-]+\s+\p{Lu}[\p{L}-]+)\s+(?:leads|works|reports|owns|approved|joined|decided)\b/gu,
  ))
    add(m[1], "person");
  for (const m of text.matchAll(
    /\b(?:Project|Team|Company|Client|Product)\s+[\p{Lu}\d][\p{L}\d_-]*(?:\s+[\p{Lu}\d][\p{L}\d_-]*){0,2}/gu,
  ))
    add(m[0], "project");
  for (const m of text.matchAll(
    /\b\p{Lu}[\p{L}-]+(?:\s+\p{Lu}[\p{L}-]+){1,2}\b/gu,
  ))
    add(m[0], "name");
  for (const m of text.matchAll(/\b[A-Z]{2,}[\d-]+\b/g))
    add(m[0], "identifier");
  const f = fact(text);
  if (f && f.subject !== "i") add(f.subject, "subject");
  return names;
}
export async function buildGraph(store, vaultId, items) {
  const nodes = new Map(),
    edges = [];
  for (const i of items) {
    const file = "notes/" + i.id,
      updatedAt = i.updatedAt;
    const kind =
      i.title === "user"
        ? "preference"
        : /\b(decided|decision|approved|chose)\b/i.test(i.content)
          ? "decision"
          : /\b(event|scheduled|kickoff|meeting|conference|launches|ships)\b/i.test(
                i.content,
              )
            ? "event"
            : "fact";
    nodes.set(i.id, {
      vaultId,
      id: i.id,
      name: i.id,
      kind: "file",
      file,
      updatedAt,
      declarationKind: kind,
    });
    for (const [key, { name, type }] of entities(i.content)) {
      const id = "entity-" + digest(key);
      if (!nodes.has(id))
        nodes.set(id, {
          vaultId,
          id,
          name,
          kind: "symbol",
          file: "entities/" + id,
          updatedAt,
          declarationKind: type,
        });
      edges.push({
        vaultId,
        fromId: i.id,
        toId: id,
        targetToken: id,
        kind: "references",
        resolutionState: "resolved",
      });
    }
  }
  await store.replaceVaultGraph(vaultId, [...nodes.values()], edges);
}
// Protect literals even on standalone SDKs predating the CLI evidence flag.
// FTS stemming narrows the pool. Exact source boundaries decide eligibility.
export function evidence(query) {
  const rules = [],
    fts = [];
  const unquoted = query.replace(/"[^"]*"|`[^`]*`/gu, " ");
  if (/["`]/u.test(unquoted)) return null;
  for (const [token] of query.matchAll(
    /"[^"]*"|`[^`]*`|[\p{L}\p{N}_]+(?:\.[\p{L}\p{N}_]+)*/gu,
  )) {
    let forms;
    if (/^["`]/.test(token)) forms = [token.slice(1, -1).trim()];
    else if (token.includes(".")) forms = [token];
    else if (/[a-z\d][A-Z]|[A-Z]{2}[a-z]|\w_\w/.test(token)) {
      const parts = token
        .replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
        .replace(/([a-z\d])([A-Z])/g, "$1 $2")
        .split(/[ _]+/)
        .filter(Boolean);
      forms = [parts.join(""), parts.join(" "), parts.join("_")];
    } else continue;
    if (rules.length >= 16 || !/[\p{L}\p{N}]/u.test(forms[0])) return null;
    const escaped = forms
      .map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("|");
    rules.push(
      new RegExp(
        "(?:^|[^\\p{L}\\p{N}_])(?:" + escaped + ")(?![\\p{L}\\p{N}_])",
        "iu",
      ),
    );
    fts.push(
      "(" +
        forms.map((v) => '"' + v.replaceAll('"', '""') + '"').join(" OR ") +
        ")",
    );
  }
  return {
    required: rules.length,
    match: fts.join(" AND "),
    hits: (s) => rules.filter((r) => r.test(s)).length,
  };
}

export async function retrieve(store, vaultId, query, mode, indexer, explicit) {
  const db = store.db,
    q = terms(query),
    weights = new Map(),
    reason = new Map();
  const anchors = evidence(query);
  if (!anchors)
    return {
      items: [],
      encoder: mode,
      degraded: false,
      reason: "invalid evidence",
    };
  const browseProfile =
    explicit &&
    /^(?:user|profile|my preferences|user preferences|what do you (?:know|remember) about me)[?.!]*$/.test(
      canonical(query),
    );
  const ids = new Set(),
    ranks = new Map(),
    fts = new Map(),
    byId = new Map();
  let degraded = false;
  if (browseProfile) {
    for (const i of db
      .prepare(
        "SELECT id FROM items WHERE vault_id=? AND title='user' ORDER BY updated_at DESC,id LIMIT 10",
      )
      .all(vaultId))
      ids.add(i.id);
  } else {
    if (anchors.required) {
      const matches = db
        .prepare(
          "SELECT item_id id FROM items_fts WHERE items_fts MATCH ? AND vault_id=? ORDER BY bm25(items_fts),item_id LIMIT 100",
        )
        .all(anchors.match, vaultId);
      for (const { id } of matches) ids.add(id);
    }
    const hits = await store.searchFts(query, { vaultId, limit: 80 });
    for (const [position, h] of hits.entries()) {
      ids.add(h.item.id);
      fts.set(h.item.id, position + 1);
    }
    try {
      const vec = encode([query], mode, indexer)[0];
      for (const h of await store.knnSearch(vec, 60, { vaultId })) {
        ids.add(h.chunk.itemId);
        ranks.set(h.chunk.id, Math.max(0, 1 - h.distance ** 2 / 2));
      }
    } catch {
      degraded = true;
    }
  }
  const get = db.prepare(
    "SELECT id,title,content,updated_at FROM items WHERE id=? AND vault_id=? AND title IN ('memory','user') AND EXISTS(SELECT 1 FROM json_each(tags) WHERE value='hermes')",
  );
  for (const id of ids) {
    const i = get.get(id, vaultId);
    if (i && anchors.hits(i.content) === anchors.required) byId.set(id, i);
  }
  const candidates = db
    .prepare(
      "SELECT * FROM chunks WHERE item_id IN (SELECT value FROM json_each(?)) ORDER BY item_id,ordinal",
    )
    .iterate(JSON.stringify([...byId.keys()]));
  for (const row of candidates) {
    const id = row.item_id;
    if (browseProfile) {
      if (byId.get(id).title === "user" && row.ordinal === 0) {
        weights.set(id, { score: 1, ordinal: 0, text: row.text });
        reason.set(id, ["requested profile"]);
      }
      continue;
    }
    const common = overlap(q, terms(row.text));
    const cosine = ranks.get(row.id) ?? 0;
    const neural = mode === "minilm" && cosine >= (explicit ? 0.44 : 0.57);
    const matched = anchors.hits(row.text);
    if (anchors.required && !matched && !explicit) continue;
    if (!common && !neural && !matched) continue;
    // A single incidental word in a longer question also gets an FTS hit.
    // Require independent support before disclosing that passage automatically.
    if (
      !explicit &&
      !matched &&
      common === 1 &&
      q.size >= 3 &&
      cosine < (mode === "minilm" ? 0.35 : 0.26)
    )
      continue;
    const score = Math.min(
      1,
      (0.55 * common) / Math.max(1, q.size) +
        0.36 * cosine +
        (common && fts.has(id) ? (0.09 * 21) / (20 + fts.get(id)) : 0) +
        (matched ? (0.52 * matched) / anchors.required : 0),
    );
    if (score < (explicit ? 0.1 : 0.2)) continue;
    if (score > (weights.get(id)?.score ?? 0)) {
      weights.set(id, { score, ordinal: row.ordinal, text: row.text });
      reason.set(id, [
        ...(matched ? ["exact evidence"] : []),
        ...(common ? ["terms"] : []),
        ...(common && fts.has(id) ? ["fts"] : []),
        ...(cosine > 0 ? [mode] : []),
      ]);
    }
  }
  // One derived hop via a shared entity. Skip hub nodes and never expand weak hits.
  const direct = [...weights]
    .sort((a, b) => b[1].score - a[1].score)
    .slice(0, 4);
  const linked =
    db.prepare(`SELECT b.from_id AS id,a.to_id AS via FROM graph_edges a JOIN graph_edges b
  ON a.vault_id=b.vault_id AND a.to_id=b.to_id WHERE a.vault_id=? AND a.from_id=?
  AND a.resolution_state='resolved' AND b.resolution_state='resolved'
  AND (SELECT count(*) FROM graph_edges c WHERE c.vault_id=a.vault_id AND c.to_id=a.to_id)<=8`);
  for (const [src, hit] of browseProfile || anchors.required ? [] : direct) {
    if (hit.score * 0.44 < (explicit ? 0.1 : 0.2)) continue;
    for (const edge of linked.all(vaultId, src)) {
      const i = byId.get(edge.id) ?? get.get(edge.id, vaultId);
      if (!i || weights.has(i.id) || (!explicit && i.title === "user"))
        continue;
      const label = db
        .prepare("SELECT name FROM graph_nodes WHERE vault_id=? AND id=?")
        .get(vaultId, edge.via)?.name;
      if (!label) continue;
      const chunk = split(i).find((c) =>
        canonical(c.text).includes(canonical(label)),
      );
      if (!chunk) continue;
      byId.set(i.id, i);
      weights.set(i.id, {
        score: hit.score * 0.44,
        text: chunk.text,
        ordinal: chunk.ordinal,
        via: label,
      });
      reason.set(i.id, ["graph"]);
    }
  }
  let size = 0;
  const results = [...weights]
    .sort(
      ([a, x], [b, y]) =>
        y.score - x.score ||
        (fts.get(a) ?? Infinity) - (fts.get(b) ?? Infinity) ||
        byId.get(b).updated_at.localeCompare(byId.get(a).updated_at) ||
        a.localeCompare(b),
    )
    .slice(0, explicit ? 10 : 4)
    .map(([id, h]) => {
      const i = byId.get(id);
      return {
        id,
        target: i.title,
        content: explicit ? i.content : h.text,
        score: +h.score.toFixed(3),
        reasons: reason.get(id),
        chunk: h.ordinal,
        ftsRank: fts.get(id),
        via: h.via,
      };
    });
  return {
    items: results.filter((h) => {
      if (!explicit) return true;
      const n = Buffer.byteLength(h.content);
      if (size + n > 48000) return false;
      size += n;
      return true;
    }),
    encoder: mode,
    degraded,
    candidates: ids.size,
    minimumScore: explicit ? 0.1 : 0.2,
  };
}
