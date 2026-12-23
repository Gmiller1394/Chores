# CLAUDE.md: Chore Champs

A chore site for one family. Page on GitHub Pages, server on Cloudflare (a Worker plus one SQLite Durable Object). README.md has setup, shipping and local testing.

| Path | What it is |
|---|---|
| `index.html` | The whole front end: HTML, CSS and JS. No build step, no framework. |
| `worker/src/server.js` | Every rule: logins, permissions, chores, stars, rewards. |
| `worker/src/index.js` | The Worker and the `Home` Durable Object: CORS, rate limits, transactions, live pushes. |
| `worker/test/rules.test.js` | Rule tests on an in-memory database. Run `npm test` in `worker/`. |

## How it fits together

- **The server decides everything.** The page sends `{type: "op", action: {op, ...}}` and draws whatever `viewFor(me)` returns. Rules are never copied into the page.
- **What `viewFor` leaves out matters:** a kid's view has no sibling balances, no approval list and, if the setting is off, no parents' chores. Hide things there, not in the page.
- **Each request is one transaction.** `no("message")` refuses with a message for the person and saves nothing. A failed login returns instead of throwing, so its count is kept.
- **Stars** are a balance on `people`, changed only through `pay()`.
- **`rev`** counts saves, so a page never replaces newer news with older.
- `VERSION` must match in `index.html` and `server.js`. Bump both when either changes how they talk. Open pages then show a Refresh button.
- Escape all text from people with `esc()` before putting it in HTML.

## Security

- The repo is public. Never commit real names, PINs, data or secrets. `ADMIN_PASSCODE` is a Cloudflare secret; `worker/.dev.vars` is for local testing and is gitignored.
- PINs are PBKDF2-SHA256 (100,000 rounds, Cloudflare's limit) with a salt each. Sessions are stored as fingerprints only.
- Only commit, push or deploy when the owner asks.
