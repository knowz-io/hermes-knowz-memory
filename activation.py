"""Reversible setup for the selected Hermes profile."""

import json
from pathlib import Path

from hermes_cli.config import ConfigStore, load_config_readonly, read_user_config_raw
from hermes_constants import get_hermes_home

ACTIVE = {
    "provider": "knowz-memory",
    "memory_enabled": False,
    "user_profile_enabled": False,
}
BUILTIN = ("", "builtin", "built-in", "none", "default")


def _patch(store, version, values):
    store.patch_keys(
        set_keys={f"memory.{key}": value for key, value in values.items()},
        unset_keys=[f"memory.{key}" for key in ACTIVE if key not in values],
        expected_version=version,
    )


def activate(home):
    from .cli import check

    if Path(home).resolve() != get_hermes_home().resolve():
        raise SystemExit("Profile changed. Run setup again.")
    store = ConfigStore.active()
    version = store.cas_version()
    config = load_config_readonly()
    current = config.get("memory", {})
    if current.get("write_approval", False) is not False:
        raise SystemExit(
            "Native approval is required. Knowz cannot stage writes for approval."
        )
    if {"memory", "*", "all"}.intersection(
        config.get("agent", {}).get("disabled_toolsets") or []
    ):
        raise SystemExit("The memory toolset is disabled. Enable it before setup.")
    saved = Path(home) / "knowz-memory" / "previous.json"
    if saved.parent.is_symlink() or saved.is_symlink():
        raise SystemExit("Cannot use a linked settings backup.")
    if saved.exists() and current.get("provider") == ACTIVE["provider"]:
        if not all(current.get(k) == v for k, v in ACTIVE.items()):
            raise SystemExit(
                "Memory settings have changed. Run hermes knowz-memory restore before setup."
            )
        check(None)
        print("Knowz Memory is already active.")
        return
    if current.get("provider", "") not in (*BUILTIN, ACTIVE["provider"]):
        raise SystemExit("A memory provider is already selected. No settings changed.")
    # If Hermes removed the plugin first, it cleared the provider key but left
    # both native flags off. Reattach without overwriting the recovery snapshot.
    if saved.exists():
        if all(
            current.get(k) is False for k in ("memory_enabled", "user_profile_enabled")
        ) and _valid(json.loads(saved.read_text(encoding="utf-8"))):
            check(None)
            _patch(store, version, ACTIVE)
            print(
                "Knowz reactivated. Run hermes knowz-memory restore to recover previous settings."
            )
            return
        raise SystemExit("A previous setup backup exists. No settings changed.")
    raw = read_user_config_raw().get("memory", {})
    previous = {k: raw[k] for k in ACTIVE if k in raw}
    # Hermes can set memory.provider directly during plugin install.
    # In that case remove this provider on restore and keep the user's flags.
    if previous.get("provider") == ACTIVE["provider"]:
        previous.pop("provider")
        print(
            "Knowz was already selected. Restore will clear it and reinstate your existing native flags."
        )
    if not _valid(previous):
        raise SystemExit("Unsupported memory settings. No settings changed.")
    check(None)
    try:
        with saved.open("x", encoding="utf-8") as out:
            json.dump(previous, out)
    except FileExistsError:
        raise SystemExit(
            "A previous setup backup exists. Resolve it before switching."
        ) from None
    try:
        _patch(store, version, ACTIVE)
    except Exception:
        if (
            store.cas_version() == version
            or load_config_readonly().get("memory", {}).get("provider")
            != ACTIVE["provider"]
        ):
            saved.unlink()
        raise
    print("Knowz Memory active. Native stores disabled, original files retained.")
    print(
        "Preview import with hermes knowz-memory migrate. Undo with hermes knowz-memory restore."
    )


def _valid(previous):
    return (
        isinstance(previous, dict)
        and previous.keys() <= ACTIVE.keys()
        and previous.get("provider", "") in BUILTIN
        and all(isinstance(v, bool) for k, v in previous.items() if k != "provider")
    )


def restore(args):
    store = ConfigStore.active()
    version = store.cas_version()
    current = load_config_readonly().get("memory", {})
    if current.get("provider") != ACTIVE["provider"]:
        raise SystemExit("The selected provider changed. No settings changed.")
    saved = get_hermes_home() / "knowz-memory" / "previous.json"
    if saved.parent.is_symlink() or saved.is_symlink() or not saved.is_file():
        raise SystemExit(
            "No native setup backup. For ZIP installations use setup_memory.py uninstall."
        )
    previous = json.loads(saved.read_text(encoding="utf-8"))
    if not _valid(previous):
        raise SystemExit("Invalid backup. No settings changed.")
    _patch(store, version, previous)
    saved.unlink()
    print(
        "Restored prior memory settings. Knowz notes remain on disk. Start a new session."
    )
