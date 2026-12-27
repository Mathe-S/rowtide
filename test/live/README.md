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

## Run a whole day

Four times before 1.0, with a deploy every hour:

```sh
mkdir -p test/live/runs
caffeinate -s pnpm live --soak 1440 --deploy 60 --max-rows 400000 --out test/live/runs/day.json
```

The 24 hours are those in which the machine is awake and the server answers.
A laptop may sleep or lose its network meanwhile: the run goes on after it,
and first checks that every device came back with nothing lost. So it may
take a few days. Restarting the machine ends it.

`caffeinate -s` keeps a Mac on its charger awake while its lid is open. A
deploy sends the code of this checkout, so leave the checkout alone until
the run ends.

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
| Every probe once | about 43,000 | minutes | about $0.05 |
| A day of four devices (`--soak 1440 --max-rows 400000`) | about 325,000 | 24 hours, 11,000 GB-s | about $0.50 |

Counted in December 2026 on the deployed Worker, the day of devices
estimated from local runs, at $1 a million rows written and $12.50 a
million GB-s. A write is 6 or 7 rows: the row, its log entry,
the version, the receipt with its two indexes, and the meter's own.

Nobody without the key can sign in, and a request without a valid token is
refused before it reaches an object.

## What it measured

On Cloudflare, on 24 December 2026, with 0.3.0-beta.1 and a
compatibility date of 1 October 2026.

| Question | Answer |
| --- | --- |
| The largest message an object takes | 31 MB, the largest tried, both awake and woken by it |
| The largest snapshot, in pages | 160 MB, the largest tried: more than the 128 MB of memory an object has |
| The largest snapshot in one piece, as protocol 1 asks for it | 120 MB; 160 MB fails with `internal` |
| Rows billed for a new row | 7 written, 55 read |
| Rows billed for a changed row | 6 written, 58 read; 91 read with ten devices to tell |
| The change log | 43 bytes an entry; 10,000 writes of one row take 426 KB |
| From sending a write to a device hearing of it, half of the times | 0.1 s with 1 or 100 devices, 0.3 to 0.4 s with 1,000 |
| The same, to the last of them | 0.1 s, 0.2 to 0.3 s, 1.0 to 1.3 s |

What follows from it:

- **The limits on a write stay.** An instant write may take 512 KB and a call
  1 MB by Rowtide's choice, not because Cloudflare takes no more. An
  application that needs more [raises both](../../docs/kit.md#the-durable-object).
- **Snapshots need no limit of their own.** The object holds one page at a
  time.
- **The log isn't compacted**
  ([why](../../docs/decisions/0009-the-log-keeps-every-entry.md)).

One laptop far from the object sent the writes and held every socket, so the
times of delivery are its own and the network's as much as the object's. One
write in twenty took up to 4 seconds to reach the last of 1,000 devices.

Devices that wrote for eight minutes while the Worker was deployed three
times lost nothing: 1,295 writes, 85 cut connections, and every replica the
same as a new snapshot at each of seven stops. The longer runs since then are in
[the benchmarks](../../docs/benchmarks.md#is-anything-lost).

The rows were one letter repeated, which compresses to almost nothing, so
the times of the snapshots say nothing about real ones. What the object
holds in memory is the text itself.
