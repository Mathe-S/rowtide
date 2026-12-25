# Notes

A board that people write on together, also offline. Made with
[Rowtide](https://github.com/Mathe-S/rowtide), on Cloudflare Workers. No
Cloudflare account is needed to run it here.

| Command | What it does |
| --- | --- |
| `npm run dev` | Builds the page and serves everything. Open the address it prints in two browsers. |
| `npm run build` | Builds the page again, also while `npm run dev` runs. Then reload. |
| `npm run typecheck` | Checks the types. |
| `npm test` | Two people in a real browser, live and offline. Once before: `npx playwright install chromium`. |

**Before you deploy:** the sign-in in `src/sign-in/` believes any name. Replace it,
and set a secret of its own with `npx wrangler secret put TOKEN_SECRET`.
