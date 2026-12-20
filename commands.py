"""Profile-local maintenance commands. These are never provider tools."""

import json
import sqlite3
import subprocess

from agent.memory_provider import is_trivial_prompt
from hermes_constants import get_hermes_home

from . import cloud
from .provider import KnowzMemory


def manage(args):
    p = KnowzMemory()
    if not p.is_available():
        raise SystemExit(p.unavailable_reason())
    command = args.operation
    try:
        p.initialize("maintenance", platform="cli", hermes_home=str(get_hermes_home()))
        if command == "cloud":
            if args.action == "enable":
                if not args.confirm:
                    raise SystemExit(
                        "Review the destination and add --confirm to permit cloud writes."
                    )
                res = cloud.configure(
                    p.directory,
                    args.profile_name,
                    args.vault_id,
                    args.include_existing,
                    args.allow_search,
                )
            elif args.action == "search":
                res = cloud.search(
                    p.directory,
                    args.query,
                    p._run("recall", query=args.query) if args.both else None,
                )
            elif args.action == "graph":
                res = cloud.search(p.directory, args.query, graph=True)
            elif args.action == "insights":
                res = cloud.insights(p.directory, args.note_id)
            elif args.action == "sequences":
                res = cloud.templates(p.directory)
            elif args.action == "run":
                if args.apply and not args.confirm:
                    raise SystemExit(
                        "Preview first. Add --apply --confirm to allow Sequence side effects."
                    )
                res = cloud.run_sequence(
                    p.directory, args.note_id, args.slug, dry_run=not args.apply
                )
            elif args.action == "run-status":
                res = cloud.run_status(p.directory, args.note_id, args.run_id)
            elif args.action == "pause":
                res = cloud.pause(p.directory)
            elif args.action == "sync":
                res = cloud.flush(p.directory)
            else:
                with cloud.connection(p.directory) as db:
                    res = cloud.status(db)
        elif command == "explain":
            if is_trivial_prompt(args.query):
                res = {"items": [], "selected": 0, "reason": "trivial prompt"}
            else:
                res = p._run(command, query=args.query[:500])
                res.pop("rendered")
        elif command == "graph":
            res = p._run(command, query=args.query[:1000])
        elif command == "embeddings":
            res = p._run("reindex", encoder=args.encoder)
        else:
            res = p._run(command)
    except cloud.Conflict as error:
        raise SystemExit(
            str(error)
            or "The linked note changed. Reconcile and sync before continuing."
        ) from None
    except (
        KeyError,
        TypeError,
        OSError,
        sqlite3.Error,
        RuntimeError,
        ValueError,
        subprocess.SubprocessError,
    ) as error:
        raise SystemExit(
            f"Operation failed ({type(error).__name__}). Verify the local encoder, profile and vault. No credentials logged."
        ) from None
    print(json.dumps(res, indent=2, ensure_ascii=False))
    if command == "cloud" and args.action == "sync" and res["pending"]:
        raise SystemExit(1)


def register(commands):
    for name in ("stats", "explain", "graph", "embeddings", "reindex", "cloud"):
        parser = commands.add_parser(name)
        parser.set_defaults(func=manage, operation=name)
        if name in ("explain", "graph"):
            parser.add_argument("query")
        if name == "embeddings":
            parser.add_argument("encoder", choices=["hash", "minilm"])
        if name == "cloud":
            actions = parser.add_subparsers(dest="action", required=True)
            search = actions.add_parser(
                "search", help="Search the connected vault explicitly"
            )
            search.add_argument("query")
            search.add_argument(
                "--both", action="store_true", help="Combine local and Platform results"
            )
            actions.add_parser(
                "graph", help="Link Platform results through shared entities"
            ).add_argument("query")
            actions.add_parser(
                "insights", help="Read enrichment for a mirrored note"
            ).add_argument("note_id")
            actions.add_parser(
                "sequences", help="List active Platform Sequences for this account"
            )
            run = actions.add_parser(
                "run", help="Run a Sequence on a mirrored note (dry run by default)"
            )
            run.add_argument("note_id")
            run.add_argument("slug")
            run.add_argument("--apply", action="store_true")
            run.add_argument("--confirm", action="store_true")
            status = actions.add_parser(
                "run-status", help="Check a Sequence and its actions"
            )
            status.add_argument("note_id")
            status.add_argument("run_id")
            for action in ("status", "sync", "pause", "enable"):
                sub = actions.add_parser(action)
                if action == "enable":
                    sub.add_argument(
                        "--knowz-profile", dest="profile_name", required=True
                    )
                    sub.add_argument("--vault-id", required=True)
                    sub.add_argument(
                        "--allow-search",
                        action="store_true",
                        help="Permit explicit model-initiated reads of this vault. Queries leave this device.",
                    )
                    sub.add_argument("--include-existing", action="store_true")
                    sub.add_argument("--confirm", action="store_true")
