from __future__ import annotations

import asyncio
import json
import os
import subprocess
from collections.abc import AsyncIterator, Sequence
from contextlib import asynccontextmanager, suppress
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from playwright.async_api import Browser, Page, Playwright, async_playwright


class BrowserAuthError(RuntimeError):
    pass


class BrowserAuth:
    """Thin Python client for the browser-auth Node lifecycle core."""

    def __init__(
        self,
        *,
        store: str | Path | None = None,
        command: Sequence[str] | None = None,
    ) -> None:
        self.store = Path(store).expanduser().resolve() if store is not None else None
        executable = os.environ.get("BROWSER_AUTH_EXECUTABLE", "browser-auth")
        self.command = tuple(command or (executable,))

    def _args(self, command: str, *arguments: str) -> list[str]:
        args = [*self.command]
        if self.store is not None:
            args.extend(["--store", str(self.store)])
        args.extend([command, *arguments])
        return args

    def _run_json(self, command: str, *arguments: str) -> dict[str, Any]:
        try:
            result = subprocess.run(
                self._args(command, *arguments, "--json"),
                check=True,
                capture_output=True,
                text=True,
            )
        except (OSError, subprocess.CalledProcessError) as error:
            detail = (
                error.stderr.strip()
                if isinstance(error, subprocess.CalledProcessError)
                else str(error)
            )
            raise BrowserAuthError(detail or f"browser-auth {command} failed") from error
        try:
            value = json.loads(result.stdout)
        except json.JSONDecodeError as error:
            raise BrowserAuthError(f"browser-auth {command} returned invalid JSON") from error
        if not isinstance(value, dict):
            raise BrowserAuthError(f"browser-auth {command} returned an invalid response")
        return value

    def path(self, key: str) -> Path:
        value = self._run_json("path", "--key", key)
        auth_dir = value.get("authDir")
        if not isinstance(auth_dir, str):
            raise BrowserAuthError("browser-auth path omitted authDir")
        return Path(auth_dir)

    def storage_state_path(self, key: str) -> Path:
        return self.path(key) / "storage-state.json"

    def status(self, key: str) -> dict[str, Any]:
        return self._run_json("status", "--key", key)

    def snapshot(
        self, key: str, *, url: str | None = None, out: str | Path | None = None
    ) -> dict[str, Any]:
        """Read-only screenshot of whatever the identity's live Chrome is
        currently showing. Requires a live Chrome from a prior `ensure`;
        makes no authentication claim and touches no storage-state or
        replay-policy files. Returns {"url", "title", "out"} with "out"
        the path the PNG was written to."""
        arguments = ["snapshot", "--key", key]
        if url:
            arguments.extend(["--url", url])
        if out:
            arguments.extend(["--out", str(out)])
        return self._run_json(*arguments)

    def stop(self, key: str) -> bool:
        value = self._run_json("stop", "--key", key)
        stopped = value.get("stopped")
        if not isinstance(stopped, bool):
            raise BrowserAuthError("browser-auth stop omitted stopped")
        return stopped

    def ensure(
        self,
        *,
        key: str,
        url: str,
        ready_button: str | None = None,
        ready_selector: str | None = None,
    ) -> None:
        arguments = self._page_arguments(
            key=key,
            url=url,
            ready_button=ready_button,
            ready_selector=ready_selector,
        )
        try:
            subprocess.run(self._args("ensure", *arguments), check=True)
        except (OSError, subprocess.CalledProcessError) as error:
            raise BrowserAuthError("browser-auth ensure failed") from error

    @staticmethod
    def _page_arguments(
        *,
        key: str,
        url: str,
        ready_button: str | None,
        ready_selector: str | None,
    ) -> list[str]:
        if not ready_button and not ready_selector:
            raise ValueError("Pass ready_button, ready_selector, or both.")
        arguments = ["--key", key, "--url", url]
        if ready_button:
            arguments.extend(["--ready-button", ready_button])
        if ready_selector:
            arguments.extend(["--ready-selector", ready_selector])
        return arguments

    @asynccontextmanager
    async def page(
        self,
        *,
        key: str,
        url: str,
        ready_button: str | None = None,
        ready_selector: str | None = None,
        replay_only: bool = False,
    ) -> AsyncIterator[Page]:
        """With replay_only, require an already verified live Chrome and never prompt."""
        arguments = self._page_arguments(
            key=key,
            url=url,
            ready_button=ready_button,
            ready_selector=ready_selector,
        )
        if replay_only:
            arguments.append("--replay-only")
        process = await asyncio.create_subprocess_exec(
            *self._args("bridge", *arguments),
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
        )
        playwright: Playwright | None = None
        browser: Browser | None = None
        failure: BaseException | None = None
        try:
            if process.stdout is None:
                raise BrowserAuthError("browser-auth bridge has no output channel")
            line = await process.stdout.readline()
            if not line:
                return_code = await process.wait()
                raise BrowserAuthError(
                    f"browser-auth bridge exited before handoff (exit {return_code})"
                )
            try:
                ready = json.loads(line)
            except json.JSONDecodeError as error:
                raise BrowserAuthError("browser-auth bridge returned invalid JSON") from error
            endpoint = ready.get("endpointUrl") if isinstance(ready, dict) else None
            target_url = ready.get("targetUrl") if isinstance(ready, dict) else None
            event = ready.get("event") if isinstance(ready, dict) else None
            if event != "ready" or not isinstance(endpoint, str):
                raise BrowserAuthError("browser-auth bridge returned an invalid handoff")

            playwright = await async_playwright().start()
            browser = await playwright.chromium.connect_over_cdp(endpoint)
            if not browser.contexts:
                raise BrowserAuthError("browser-auth Chrome exposed no browser context")
            context = browser.contexts[0]
            pages = context.pages
            page = next((candidate for candidate in pages if candidate.url == target_url), None)
            if page is None and isinstance(target_url, str):
                target_origin = urlparse(target_url).netloc
                page = next(
                    (
                        candidate
                        for candidate in reversed(pages)
                        if urlparse(candidate.url).netloc == target_origin
                    ),
                    None,
                )
            page = page or (pages[-1] if pages else await context.new_page())
            yield page
        except BaseException as error:
            failure = error
            raise
        finally:
            cleanup_error: BaseException | None = None
            if browser is not None:
                try:
                    await browser.close()
                except BaseException as error:
                    cleanup_error = cleanup_error or error
            if playwright is not None:
                try:
                    await playwright.stop()
                except BaseException as error:
                    cleanup_error = cleanup_error or error
            if process.stdin is not None and not process.stdin.is_closing():
                try:
                    process.stdin.write(b'{"command":"release"}\n')
                    await process.stdin.drain()
                    process.stdin.close()
                    await process.stdin.wait_closed()
                except (BrokenPipeError, ConnectionResetError) as error:
                    cleanup_error = cleanup_error or error
            try:
                return_code = await asyncio.wait_for(process.wait(), timeout=30)
            except TimeoutError:
                with suppress(ProcessLookupError):
                    process.terminate()
                return_code = await process.wait()
            if return_code != 0:
                cleanup_error = cleanup_error or BrowserAuthError(
                    f"browser-auth bridge cleanup failed (exit {return_code})"
                )
            if cleanup_error is not None and failure is None:
                if isinstance(cleanup_error, BrowserAuthError):
                    raise cleanup_error
                raise BrowserAuthError("browser-auth bridge cleanup failed") from cleanup_error
