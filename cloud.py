"""Opt-in, one-way Knowz Platform mirror. Local SQLite is authoritative."""

import fcntl
import hashlib
import json
import os
import re
import shutil
import sqlite3
import subprocess
import tempfile
import threading
import uuid
from contextlib import contextmanager
from pathlib import Path

from hermes_cli.config import load_config_readonly

API = "https://api.knowz.io"
VAULT = "bec12ef8-40d4-4fce-8da9-8584f36ac348"


class Conflict(RuntimeError):
    """Do not overwrite a changed or unowned remote note."""


def fingerprint(text):
    return hashlib.sha256(text.encode()).hexdigest()


def identifier(value):
    if (
        not isinstance(value, str)
        or str(uuid.UUID(value)) != value
        or uuid.UUID(value).int == 0
    ):
        raise ValueError("Expected a canonical non-empty UUID")
    return value


def destination(profile, vault):
    if (
        not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}", profile)
        or profile.lower() == "default"
    ):
        raise ValueError("Select a named Knowz CLI profile")
    return profile, identifier(vault)


def request(profile, vault, *args):
    binary = shutil.which("knowz")
    if not binary or not Path(binary).is_absolute():
        raise RuntimeError("Knowz CLI unavailable")
    profile, vault = destination(profile, vault)
    env = cli_environment()
    result = subprocess.run(
        [
            binary,
            *args,
            "--profile",
            profile,
            "--api-url",
            API,
            "--vault",
            vault,
            "--json",
        ],
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        check=True,
        timeout=25,
    )
    return json.loads(result.stdout)


@contextmanager
def connection(directory):
    path = directory / "memory.db"
    if directory.is_symlink() or path.is_symlink() or not path.is_file():
        raise ValueError("Invalid store")
    db = sqlite3.connect(
        path.as_uri() + "?mode=rw", uri=True, timeout=15, isolation_level=None
    )
    db.row_factory = sqlite3.Row
    try:
        yield db
    finally:
        db.close()


@contextmanager
def lock(directory, wait):
    with os.fdopen(
        os.open(
            directory / "cloud.lock", os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW, 0o600
        ),
        "w",
    ) as f:
        fcntl.flock(f, fcntl.LOCK_EX | (0 if wait else fcntl.LOCK_NB))
        yield


def config(db):
    return db.execute("SELECT * FROM hermes_cloud WHERE singleton=1").fetchone()


def status(db):
    c = config(db)
    data = {
        "enabled": bool(c and c["enabled"]),
        "destination": None if not c else [c["profile"], c["vault"]],
    }
    data["allow_search"] = data["enabled"] and search_allowed(db)
    data["pending"] = db.execute(
        "SELECT count(*) FROM hermes_queue WHERE op!='done'"
    ).fetchone()[0]
    data["mirrored"] = db.execute(
        "SELECT count(*) FROM hermes_queue WHERE op='done'"
    ).fetchone()[0]
    data["problems"] = [
        dict(r)
        for r in db.execute(
            "SELECT id,problem FROM hermes_queue WHERE problem IS NOT NULL LIMIT 25"
        )
    ]
    return data


def check_policy():
    if (
        load_config_readonly().get("memory", {}).get("write_approval", False)
        is not False
    ):
        raise PermissionError("Native write approval is required")


def configure(directory, profile, vault, include_existing=False, allow_search=False):
    check_policy()
    profile, vault = destination(profile, vault)
    with lock(directory, True), connection(directory) as db:
        c = config(db)
        if c and (profile, vault) != (c["profile"], c["vault"]):
            raise ValueError(
                "A different destination is already bound. Use a separate Hermes profile."
            )
        available = request(profile, vault, "vault", "list")
        if not isinstance(available, list) or not any(
            v.get("id") == vault for v in available
        ):
            raise ValueError("The vault is unavailable on this profile")
        db.execute("BEGIN IMMEDIATE")
        db.execute(
            "INSERT INTO hermes_cloud VALUES(1,1,?,?,?) ON CONFLICT(singleton) DO UPDATE SET enabled=1",
            (profile, vault, uuid.uuid4().hex),
        )
        db.execute(
            "INSERT OR REPLACE INTO hermes_meta VALUES('allow_search',?)",
            ("yes" if allow_search else "no",),
        )
        if include_existing:
            db.execute(
                """INSERT OR IGNORE INTO hermes_queue(id,op,generation)
            SELECT id,'put',1 FROM items WHERE vault_id=? AND title IN ('memory','user')
            AND EXISTS(SELECT 1 FROM json_each(tags) WHERE value='hermes')""",
                (VAULT,),
            )
        db.commit()
        return status(db)


def pause(directory):
    with lock(directory, True), connection(directory) as db:
        if not db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='hermes_cloud'"
        ).fetchone():
            return {"enabled": False}
        db.execute("UPDATE hermes_cloud SET enabled=0")
        return status(db)


def transfer(db, c, row):
    from .provider import safe

    local_id = identifier(row["id"])
    remote = row["remote"]
    marker = "hermes-" + fingerprint(c["scope"] + local_id)[:32]

    def api(*args):
        return request(c["profile"], c["vault"], "knowledge", *args)

    def fetch(item_id):
        k = api("get", identifier(item_id), "--content")
        if (
            not isinstance(k, dict)
            or not isinstance(k.get("content"), str)
            or k.get("id") != item_id
            or k.get("vaultId") != c["vault"]
            or marker not in (k.get("tags") or [])
        ):
            raise Conflict()
        return fingerprint(k["content"])

    item = db.execute(
        "SELECT title,content,tags FROM items WHERE id=? AND vault_id=?",
        (local_id, VAULT),
    ).fetchone()
    if row["op"] == "put":
        if (
            not item
            or item["title"] not in ("memory", "user")
            or "hermes" not in json.loads(item["tags"])
            or not safe(item["content"])
        ):
            raise Conflict()
        wanted = fingerprint(item["content"])
    else:
        if row["op"] != "delete" or item:
            raise Conflict()
        wanted = None
    if not remote:
        # A lost response must not cause an untracked duplicate.
        found = api("list", "--tag", marker, "--page-size", "20")
        hits = [
            i
            for i in found["items"]
            if marker in (i.get("tags") or []) and i["vaultId"] == c["vault"]
        ]
        if (
            len(hits) > 1
            or len(hits) != len(found["items"])
            or (found.get("total") or 0) > len(hits)
        ):
            raise Conflict()
        if hits:
            remote = identifier(hits[0]["id"])
    try:
        current = fetch(remote) if remote else None
    except subprocess.CalledProcessError as e:
        # CLI exit 5 means HTTP 404. Only acknowledge a missing item after
        # a verified delete was attempted and its per-note marker is gone.
        if e.returncode != 5 or wanted is not None or row["attempt_hash"] != "deleting":
            raise
        found = api("list", "--tag", marker, "--page-size", "20")
        if found["items"] or found.get("total"):
            raise Conflict()
        return None, None
    if current is not None and current not in (
        row["last_hash"],
        row["attempt_hash"],
        wanted,
    ):
        raise Conflict()
    if current == wanted:
        return remote, wanted
    # Skip stale work. A newer edit queued during a request is preserved on acknowledgement.
    if not db.execute(
        "SELECT 1 FROM hermes_queue WHERE id=? AND generation=?",
        (local_id, row["generation"]),
    ).fetchone():
        return row["remote"], row["last_hash"]
    if wanted is None:
        db.execute(
            "UPDATE hermes_queue SET last_hash=?,attempt_hash='deleting' WHERE id=?",
            (current, local_id),
        )
        if remote and api("delete", remote, "--yes").get("deleted") != remote:
            raise Conflict()
        return None, None
    db.execute("UPDATE hermes_queue SET attempt_hash=? WHERE id=?", (wanted, local_id))
    with tempfile.TemporaryDirectory(dir=dbdir(db)) as temp:
        file = Path(temp) / "note.txt"
        file.write_text(item["content"], encoding="utf8")
        if remote:
            ack = api("update", remote, "--file", str(file))
            if ack.get("id") != remote:
                raise Conflict()
        else:
            ack = api(
                "create",
                "Hermes " + item["title"] + " " + marker[-10:],
                "--type",
                "Note",
                "--tag",
                marker,
                "--file",
                str(file),
            )
            remote = identifier(ack["id"])
            db.execute(
                "UPDATE hermes_queue SET remote=? WHERE id=?", (remote, local_id)
            )
    if fetch(remote) != wanted:
        raise Conflict()
    return remote, wanted


def dbdir(db):
    return Path(db.execute("PRAGMA database_list").fetchone()["file"]).parent


def flush(directory, wait=True):
    check_policy()
    with lock(directory, wait), connection(directory) as db:
        c = config(db)
        if not c or not c["enabled"]:
            return status(db)
        rows = db.execute(
            "SELECT * FROM hermes_queue WHERE op!='done' ORDER BY problem IS NOT NULL,rowid"
        ).fetchall()
        for row in rows:
            check_policy()
            try:
                remote, last = transfer(db, c, row)
            except (Conflict, ValueError, KeyError, TypeError):
                db.execute(
                    "UPDATE hermes_queue SET problem='conflict' WHERE id=?",
                    (row["id"],),
                )
                continue
            except (RuntimeError, OSError, subprocess.SubprocessError):
                db.execute(
                    "UPDATE hermes_queue SET problem='retry' WHERE id=?", (row["id"],)
                )
                break
            db.execute("BEGIN IMMEDIATE")
            if row["op"] == "delete":
                db.execute(
                    "DELETE FROM hermes_queue WHERE id=? AND generation=?",
                    (row["id"], row["generation"]),
                )
            else:
                db.execute(
                    """UPDATE hermes_queue SET remote=?,last_hash=?,attempt_hash=NULL,problem=NULL,
                op=CASE WHEN generation=? THEN 'done' ELSE op END WHERE id=?""",
                    (remote, last, row["generation"], row["id"]),
                )
            db.commit()
        return status(db)


def schedule(directory):
    # Never wait for the network on the agent path. Shutdown leaves work durable.
    def worker():
        try:
            flush(directory, wait=False)
        except (OSError, sqlite3.Error, ValueError, RuntimeError):
            pass

    import contextvars

    context = contextvars.copy_context()
    threading.Thread(
        target=context.run, args=(worker,), daemon=True, name="knowz-mirror"
    ).start()


def cli_environment():
    # Explicit service, account profile and vault. Do not inherit ambient token overrides.
    return {
        k: v
        for k, v in os.environ.items()
        if k
        in (
            "HOME",
            "USER",
            "LOGNAME",
            "PATH",
            "LANG",
            "TMPDIR",
            "XDG_RUNTIME_DIR",
            "DBUS_SESSION_BUS_ADDRESS",
        )
    }


READ_ERRORS = (
    ValueError,
    TypeError,
    KeyError,
    OSError,
    RuntimeError,
    sqlite3.Error,
    subprocess.SubprocessError,
)


def search_allowed(db):
    return bool(
        db.execute(
            "SELECT 1 FROM hermes_meta WHERE key='allow_search' AND value='yes'"
        ).fetchone()
    )


def active(db, agent=False):
    c = config(db)
    if not c or not c["enabled"] or (agent and not search_allowed(db)):
        raise PermissionError("Enable Platform access first")
    destination(c["profile"], c["vault"])
    return c


def platform_read(c, operation, **params):
    from .provider import runtime

    node, sdk = runtime()
    profile, vault = destination(c["profile"], c["vault"])
    data = dict(operation=operation, api=API, profile=profile, vault=vault, **params)
    out = subprocess.run(
        [node, Path(__file__).with_name("platform.mjs"), sdk],
        env=cli_environment(),
        input=json.dumps(data).encode(),
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        timeout=24,
        check=True,
    )
    return json.loads(out.stdout)


def clean(value):
    from .provider import safe

    return value if safe(value) else None


def mapping(db, local_id):
    row = db.execute(
        """SELECT q.*, i.content FROM hermes_queue q JOIN items i ON i.id=q.id
        WHERE q.id=? AND q.op='done' AND i.vault_id=? AND i.title IN ('memory','user')
        AND EXISTS(SELECT 1 FROM json_each(i.tags) WHERE value='hermes')""",
        (identifier(local_id), VAULT),
    ).fetchone()
    if not row or not row["remote"] or fingerprint(row["content"]) != row["last_hash"]:
        raise Conflict("Sync this note first")
    identifier(row["remote"])
    return row


def validate(c, row, remote):
    marker = "hermes-" + fingerprint(c["scope"] + row["id"])[:32]
    if (
        remote.get("id") != row["remote"]
        or remote.get("vaultId") != c["vault"]
        or marker not in (remote.get("tags") or [])
        or remote.get("content") != row["content"]
    ):
        raise Conflict("Remote item has changed")


def search(directory, query, local=None, agent=False, graph=False):
    if not clean(query) or len(query) > 1000:
        raise ValueError("Unsafe search")
    try:
        # Do not block a Hermes turn behind a slow sync.
        with lock(directory, not agent), connection(directory) as db:
            c = active(db, agent)
            report = platform_read(c, "graph" if graph else "search", query=query)
            ranked = {}
            for rank, item in enumerate((local or {}).get("items", [])):
                ranked[item["id"]] = {
                    **item,
                    "sources": ["local"],
                    "rrf": 1 / (61 + rank),
                }
            for rank, hit in enumerate(report["items"]):
                key = identifier(hit["id"])
                if hit.get("vaultId") != c["vault"] or not clean(hit.get("content")):
                    continue
                q = db.execute(
                    "SELECT id,op FROM hermes_queue WHERE remote=?", (key,)
                ).fetchone()
                if q:
                    if q["op"] != "done":
                        continue
                    try:
                        validate(c, mapping(db, q["id"]), hit)
                    except Conflict:
                        continue
                    note_id = q["id"]
                else:
                    if any(t.startswith("hermes-") for t in hit.get("tags") or []):
                        continue
                    note_id = "platform:" + key
                snippet = hit.get("excerpt") or hit["content"][:1600]
                if not clean(snippet):
                    continue
                entry = ranked.setdefault(
                    note_id,
                    {
                        "id": note_id,
                        "target": "platform",
                        "content": snippet,
                        "reasons": [],
                        "sources": [],
                        "rrf": 0,
                    },
                )
                entry["sources"].append("platform")
                entry["platform_id"] = key
                if clean(hit.get("title")):
                    entry["title"] = hit["title"][:180]
                entry["reasons"].extend(hit["reasons"])
                entry["rrf"] += 1 / (61 + rank)
                if graph:
                    entry["entities"] = [
                        e for e in hit.get("entities", []) if clean(e["name"])
                    ][:24]
                if clean(hit.get("summary")):
                    entry["summary"] = hit["summary"][:640]
            items = sorted(ranked.values(), key=lambda i: -i["rrf"])[:10]
            if graph:
                nodes = {}
                edges = []
                for note in items:
                    nodes[note["id"]] = {
                        "title": note.get("title"),
                        "id": note["id"],
                        "type": "note",
                        "platform_id": note["platform_id"],
                    }
                    for entity in note["entities"]:
                        nodes[entity["id"]] = entity
                        edges.append(
                            {
                                "from": note["id"],
                                "to": entity["id"],
                                "relation": "mentions",
                            }
                        )
                return {
                    "nodes": list(nodes.values()),
                    "edges": edges,
                    "unavailable": report.get("unavailable", []),
                }
            return {
                "items": items,
                "platform": "partial" if report.get("unavailable") else "ok",
                "unavailable": report.get("unavailable", []),
                "ranking": "reciprocal rank fusion",
            }
    except READ_ERRORS:
        if local is None:
            raise
        return {**local, "platform": "unavailable"}


def insights(directory, local_id, agent=False):
    with lock(directory, not agent), connection(directory) as db:
        c = active(db, agent)
        row = mapping(db, local_id)
        data = platform_read(c, "insights", id=row["remote"])
        validate(c, mapping(db, local_id), data)
        entities = [e for e in data["entities"] if clean(e["name"])][:24]
        extractions = [
            x
            for x in data["extractions"]
            if clean(json.dumps(x, ensure_ascii=False)) and safe_fields(x["fields"])
        ]
        stages = [
            e
            for e in data["stages"]
            if clean(e["stage"]) and isinstance(e["success"], bool)
        ]
        status = clean(data.get("status")) or "unavailable"
        return {
            "id": local_id,
            "status": status,
            "stages": stages,
            "partial": status.lower() not in ("completed", "complete", "succeeded")
            or bool(data["unavailable"]),
            "chunks": data.get("chunks"),
            "summary": clean(data.get("summary")),
            "entities": entities,
            "edges": [
                {"from": local_id, "to": e["id"], "relation": "mentions"}
                for e in entities
            ],
            "extractions": extractions,
            "unavailable": data["unavailable"],
        }


def safe_fields(value, depth=0):
    if depth > 6:
        return False
    if isinstance(value, dict):
        return all(
            not re.search(
                "pass(word|phrase)|credential|secret|token|api.?key", k, re.IGNORECASE
            )
            and safe_fields(v, depth + 1)
            for k, v in value.items()
        )
    if isinstance(value, list):
        return all(safe_fields(v, depth + 1) for v in value)
    return not isinstance(value, str) or bool(clean(value))


def templates(directory):
    with lock(directory, True), connection(directory) as db:
        c = active(db)
        result = request(
            c["profile"], c["vault"], "pipeline", "list", "--page-size", "100"
        )
        return [
            {k: t.get(k) for k in ("slug", "templateVersion", "actionCount")}
            for t in result["items"]
            if t.get("isActive") and clean(t.get("slug"))
        ]


def run_sequence(directory, local_id, slug, dry_run=True):
    if not re.fullmatch("[A-Za-z0-9][A-Za-z0-9_-]{0,100}", slug):
        raise ValueError("Invalid slug")
    check_policy()
    with lock(directory, True), connection(directory) as db:
        c = active(db)
        row = mapping(db, local_id)

        def api(*args):
            return request(c["profile"], c["vault"], *args)

        template = api("pipeline", "get", slug)
        if not template.get("isActive") or template["slug"] != slug:
            raise Conflict("Inactive Sequence")
        remote = api("knowledge", "get", row["remote"], "--content")
        current = mapping(db, local_id)
        validate(c, current, remote)
        if row["generation"] != current["generation"]:
            raise Conflict("Note changed. Preview it again.")
        check_policy()
        key = fingerprint(
            json.dumps(
                [
                    c["scope"],
                    row["remote"],
                    row["last_hash"],
                    template["id"],
                    template["templateVersion"],
                    dry_run,
                ]
            )
        )
        ack = api(
            "pipeline",
            "run",
            slug,
            "--knowledge",
            row["remote"],
            "--idempotency-key",
            key,
            *(["--dry-run"] if dry_run else []),
        )
        return {
            "runId": identifier(ack["runId"]),
            "dryRun": dry_run,
            "status": clean(ack["status"]),
        }


def run_status(directory, local_id, run_id):
    with lock(directory, True), connection(directory) as db:
        c = active(db)
        row = mapping(db, local_id)
        report = request(
            c["profile"], c["vault"], "pipeline", "status", identifier(run_id)
        )
        if report["id"] != run_id or report.get("knowledgeId") != row["remote"]:
            raise Conflict()
        return {
            "runId": run_id,
            "status": clean(report["status"]),
            "actions": [
                {
                    "order": a.get("actionOrder"),
                    "name": clean(a.get("actionName")),
                    "status": clean(a.get("status")),
                }
                for a in (report.get("actionRuns") or [])[:50]
            ],
        }
