"""Explicit, non-destructive migration from the active profile's built-in stores."""

import json
import tempfile

from hermes_constants import get_hermes_home

from .activation import restore
from .provider import KnowzMemory, safe


def migrate(args):
    home = get_hermes_home()
    provider = KnowzMemory()
    if args.apply and not provider.is_available():
        raise SystemExit(provider.unavailable_reason())
    if args.apply:
        provider.initialize(
            "migration", hermes_home=str(home), platform="cli", agent_context="primary"
        )
    for target, name in (("memory", "MEMORY.md"), ("user", "USER.md")):
        source = home / "memories" / name
        if source.is_symlink() or source.parent.is_symlink():
            raise SystemExit("Refusing symlinked memory source.")
        if not source.is_file():
            print(f"{name} absent")
            continue
        for n, raw in enumerate(source.read_text(encoding="utf-8").split("\n§\n"), 1):
            content = raw.strip()
            if not content:
                continue
            if not safe(content):
                status = "skipped (unsafe or over 12000 characters)"
            elif args.apply:
                result = json.loads(
                    provider.handle_tool_call(
                        "knowz_remember", {"target": target, "content": content}
                    )
                )
                if "error" in result:
                    raise SystemExit(result["error"])
                status = "stored " + result["id"]
            else:
                status = f"eligible ({len(content)} characters)"
            print(f"{name} entry {n}: {status}")


def check(args):
    """Check the selected profile and exercise writes only in a disposable store."""
    provider = KnowzMemory()
    if not provider.is_available():
        raise SystemExit(provider.unavailable_reason())
    provider.initialize("check", hermes_home=str(get_hermes_home()), platform="cli")
    model = provider._run("probe")["encoder"]
    with tempfile.TemporaryDirectory() as home:
        provider = KnowzMemory()
        provider.initialize("save", hermes_home=home, platform="cli")
        if model != "hash":
            provider._run("reindex", encoder=model)
        text = "Starfruit ships Wednesday"
        result = json.loads(
            provider.handle_tool_call(
                "knowz_remember", {"target": "memory", "content": text}
            )
        )
        if "id" not in result:
            raise SystemExit(result.get("error", "Knowz write failed"))
        for platform in ("cli", "desktop", "tui"):
            fresh = KnowzMemory()
            fresh.initialize(
                "recall",
                hermes_home=home,
                platform=platform,
                gateway_session_key="agent:main:local:dm:local-check",
                chat_id="local-check",
                chat_type="dm",
            )
            if text not in fresh.prefetch("When does Starfruit ship?"):
                raise SystemExit(f"Knowz recall failed for {platform}")
    print("Knowz memory check passed")


def register_cli(subparser):
    commands = subparser.add_subparsers(required=True)
    from .commands import register

    register(commands)
    commands.add_parser(
        "restore", help="Undo native setup, keeping all data"
    ).set_defaults(func=restore)
    commands.add_parser(
        "check", help="Test storage and recall with synthetic data"
    ).set_defaults(func=check)
    command = commands.add_parser(
        "migrate", help="Preview native memory import. Existing files are preserved."
    )
    command.add_argument(
        "--apply", action="store_true", help="Copy reviewed entries to Knowz"
    )
    command.set_defaults(func=migrate)
