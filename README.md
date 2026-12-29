# browser-auth

Reusable, verified browser identities for login walls, 2FA, Cloudflare, and device-bound sessions. It uses installed Chrome with one private profile per identity and never treats a cookie file or vanished challenge as proof of access.

## Authenticate

```sh
browser-auth ensure \
  --key example/personal \
  --url https://example.com/account \
  --ready-selector '[data-testid="account"]'
```

Complete login or the challenge in the Chrome window and leave it open. The command succeeds only when the protected detector is visible.

Waiting for that detector does not prove a challenge exists. Inspect the live page and report ordinary ZIP-code, location, cookie, or preference prompts by their exact visible text; call a page Cloudflare, CAPTCHA, or login only when a known challenge or login surface is positively present.

```sh
browser-auth status --key example/personal
browser-auth list
browser-auth rename --from example/personal --to example/alex
browser-auth stop --key example/alex
browser-auth help ensure
```

There is no browser-auth TTL. Chrome stays open until stopped; its profile and saved state remain after that. The site decides when authentication expires, so every use rechecks protected content and requests one refresh only when reuse fails.

Each identity is a dedicated automation profile with a one-tab steady state. Successful verification and authenticated lease cleanup close duplicate or temporary pages and retain only the active protected-content tab. Callers should reuse the supplied page and close any intentional popup as soon as its data is captured.

`rename` moves an identity to a new key while preserving `identityId`, Chrome profile, and storage state. It refuses while live Chrome is running for `--from`.

## Store

Resolution order is `--store` or the SDK constructor, then `BROWSER_AUTH_STORE`, then the OS data directory:

- macOS: `~/Library/Application Support/browser-auth`
- Windows: `%LOCALAPPDATA%\browser-auth`
- Linux: `${XDG_DATA_HOME:-~/.local/share}/browser-auth`

Keys are opaque and scoped to one store. `personal` in two stores means two independent identities. Each store and identity has a private UUID manifest; directory names use a readable slug plus a 128-bit SHA-256 prefix.

## Node

```ts
import { browserAuth } from 'browser-auth';

await browserAuth.withPage(
	{
		key: 'example/personal',
		url: 'https://example.com/account',
		readySelector: '[data-testid="account"]',
	},
	async (page) => page.title(),
);
```

Use `new BrowserAuth({ store: '/another/store' })` for an explicit store.

## Python

Install the Python package and the `browser-auth` CLI, then:

```py
from browser_auth import BrowserAuth

auth = BrowserAuth()
async with auth.page(
    key="example/personal",
    url="https://example.com/account",
    ready_selector='[data-testid="account"]',
) as page:
    print(await page.title())
```

Use `BrowserAuth(store="/another/store")` for an explicit store. Python is a thin bridge into the same Node lifecycle; it does not reimplement locks, descriptors, replay, or persistence.

Full lifecycle and reliability rationale: [`docs/mine/browser-auth.md`](../../docs/mine/browser-auth.md) and [`docs/mine/browser-auth-reliability.md`](../../docs/mine/browser-auth-reliability.md).
