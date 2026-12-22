# The deployed test Worker

Some questions only a real server answers: how large a message a sleeping
object takes, when a snapshot runs out of memory, what a write is billed,
and whether anything is lost over a day with deploys in it. `pnpm live`
asks them of a small Worker with made-up rows.

Try it on your own machine first. This needs no account:

```sh
pnpm live --local --probe cost --probe fanout
```

```sh
pnpm live --local --soak 1 --every-ms 300 --rest-minutes 0.3
```

A local run can't tell the sizes and memory limits of Cloudflare's own
machines.

## Deploy it

The Worker answers nothing until both secrets are set. Make each one a long
random text, and keep `LIVE_KEY` for the runs.

```sh
pnpm dlx wrangler@4.160.0 deploy --config test/live/wrangler.jsonc
```

```sh
pnpm dlx wrangler@4.160.0 secret put TOKEN_SECRET --config test/live/wrangler.jsonc
```

```sh
pnpm dlx wrangler@4.160.0 secret put LIVE_KEY --config test/live/wrangler.jsonc
```

Then set `ROWTIDE_LIVE_URL` and `ROWTIDE_LIVE_KEY` and run `pnpm live`.
`wrangler delete` with the same `--config` removes it all.

## What it can cost

Two caps hold, one on each side:

- **In the Worker.** There are two objects. Each refuses everything for the
  rest of the UTC day after 750,000 rows written or 300 million read. At
  both caps every day of a month, that is 45 million rows written, within
  the 50 million of Cloudflare's paid plan. The plan's amounts are for the
  whole account, so other Workers on it use them too.
- **In the script.** A run stops at 200,000 rows written (`--max-rows`).

| Run | Rows written | Awake | If the plan's amounts are used up |
| --- | --- | --- | --- |
| Every probe once | about 65,000 | minutes | about $0.07 |
| A day of four devices (`--soak 1440 --max-rows 400000`) | about 325,000 | 24 hours, 11,000 GB-s | about $0.50 |

Estimated in December 2026 from local runs, at $1 a million rows written
and $12.50 a million GB-s. A write is 6 or 7 rows: the row, its log entry,
the version, the receipt with its two indexes, and the meter's own.

Nobody without the key can sign in, and a request without a valid token is
refused before it reaches an object.
