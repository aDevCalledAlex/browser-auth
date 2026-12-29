from __future__ import annotations

import stat
from pathlib import Path

import pytest

from browser_auth import BrowserAuth


def write_fake_cli(path: Path) -> None:
    path.write_text(
        """#!/usr/bin/env python3
import json
import sys

command = next(value for value in sys.argv[1:] if value in {"ensure", "path", "status", "stop"})
key = sys.argv[sys.argv.index("--key") + 1]
store = sys.argv[sys.argv.index("--store") + 1] if "--store" in sys.argv else "/default"
if command == "ensure":
    assert "--ready-selector" in sys.argv
elif command == "path":
    print(json.dumps({"store": store, "key": key, "authDir": f"{store}/identities/{key}"}))
elif command == "status":
    print(json.dumps({"store": store, "key": key, "live": "missing"}))
else:
    print(json.dumps({"store": store, "key": key, "stopped": False}))
""",
        encoding="utf-8",
    )
    path.chmod(path.stat().st_mode | stat.S_IXUSR)


def test_thin_sync_interface_delegates_to_cli(tmp_path: Path) -> None:
    executable = tmp_path / "browser-auth"
    write_fake_cli(executable)
    store = tmp_path / "store"
    auth = BrowserAuth(store=store, command=[str(executable)])

    assert auth.path("linkedin/work") == store / "identities/linkedin/work"
    assert auth.status("linkedin/work")["live"] == "missing"
    assert auth.stop("linkedin/work") is False
    auth.ensure(
        key="linkedin/work",
        url="https://example.com/account",
        ready_selector='[data-testid="account"]',
    )


async def test_page_requires_a_positive_detector() -> None:
    auth = BrowserAuth()

    with pytest.raises(ValueError, match="ready_button"):
        async with auth.page(key="example", url="https://example.com"):
            pass


@pytest.mark.parametrize("replay_only", [False, True])
async def test_bridge_replay_only_is_opt_in(tmp_path: Path, replay_only: bool) -> None:
    from browser_auth import BrowserAuthError

    executable = tmp_path / "browser-auth"
    executable.write_text(
        "#!/usr/bin/env python3\n"
        "import sys\n"
        f"assert ('--replay-only' in sys.argv) == {replay_only}\n"
        "sys.exit(7)\n"
    )
    executable.chmod(executable.stat().st_mode | stat.S_IXUSR)
    auth = BrowserAuth(command=[str(executable)])
    options = {"replay_only": True} if replay_only else {}
    with pytest.raises(BrowserAuthError, match="exit 7"):
        async with auth.page(
            key="example", url="https://example.com", ready_button="Account", **options
        ):
            pytest.fail("Expected bridge to fail closed")
