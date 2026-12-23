# CLAUDE.md: Chore Champs

A chore site for one family. Page on GitHub Pages, server on Cloudflare (a Worker plus one SQLite Durable Object). README.md has setup, shipping and local testing.

| Path | What it is |
|---|---|
| `index.html` | The whole front end: HTML, CSS and JS. No build step, no framework. |
| `worker/src/server.js` | Every rule: logins, permissions, chores, stars, rewards, pay, taxes. |
| `worker/src/index.js` | The Worker and the `Home` Durable Object: CORS, rate limits, transactions, live pushes. |
| `worker/test/rules.test.js` | Rule tests on an in-memory database. Run `npm test` in `worker/`. |

## How it fits together

- **The server decides everything.** The page sends `{type: "op", action: {op, ...}}` and draws whatever `viewFor(me)` returns. Rules are never copied into the page.
- **What `viewFor` leaves out matters:** a kid's view has no sibling balances, no approval list and, if the setting is off, no parents' chores. Hide things there, not in the page.
- **Each request is one transaction.** `no("message")` refuses with a message for the person and saves nothing. A failed login returns instead of throwing, so its count is kept.
- **Stars** are a balance on `people`, changed only through `pay()`.
- **Money** is whole cents, and tax rates are hundredths of a percent (620 is 6.2%). `people.cash` changes only through `moveCash()` and the tax fund through `moveFund()`, so both have a full history. `payday` marks each paid `done` row with its `stub`; a stub keeps its own copy of the tax lines, so changing a tax never rewrites an old paycheck.
- **New columns** go in the list after the tables in `makeServer`, with a default, so the live database gains them on the next deploy.
- **`rev`** counts saves, so a page never replaces newer news with older.
- `VERSION` must match in `index.html` and `server.js`. Bump both when either changes how they talk. Open pages then show a Refresh button.
- **One page, two layouts.** Under 1000px wide is the phone layout. From 1000px, one media query moves the tabs to the side and lays each screen out in columns. `.cols`, `.col` and `.actions` do nothing on phones; `.desk` shows only on computers and `.phone` only on phones.
- Escape all text from people with `esc()` before putting it in HTML.

## Security

- The repo is public. Never commit real names, PINs, data or secrets. `ADMIN_PASSCODE` is a Cloudflare secret; `worker/.dev.vars` is for local testing and is gitignored.
- PINs are PBKDF2-SHA256 (100,000 rounds, Cloudflare's limit) with a salt each. Sessions are stored as fingerprints only.
- Only commit, push or deploy when the owner asks.
