# Benchmarks

What Rowtide costs, how to measure it yourself, and what happens to writes when the
connection is cut hundreds of times. All of it is made-up data. For other engines see
[the comparison](./comparison.md): we haven't measured them, so nothing here says that
Rowtide is faster than one.

## What a person waits

In Chromium 156 on an Apple M4 Pro, on 27 December 2026, with 0.3.0-beta.3 installed as an
application has it. Two people, each with a browser profile and a replica on disk of their
own, use one list. The server is a local Durable Object, so nothing crosses a network.

| | 10,000 rows | 100,000 rows |
| --- | --- | --- |
| First visit: every row fetched and saved, the first 50 shown | 236 ms | 674 ms |
| Later visit: the first 50 shown from the saved replica | 96 ms | 95 ms |
| One row read by its key, from the page to the replica and back | 0.1 ms | 0.1 ms |
| From a click to the changed row, online | 2.0 ms | 2.0 ms |
| From a click to the changed row, offline | 3.5 ms | 4.4 ms |
| From a click to the changed row in the other person's browser | 3.3 ms | 3.2 ms |
| Back online: 125 waiting writes sent and confirmed | 113 ms | 150 ms |

Medians. One in twenty clicks took more than 3.2 ms online and 5.9 ms offline. A time ends
when the page's HTML has the change, before the screen paints it.

A visit starts when the page is asked for, so it includes loading the page, React and
SQLite, all from the same machine. Over a network the first visit also has to fetch
Rowtide's browser code, 49 KB, and SQLite, 407 KB of WebAssembly, both gzipped. Drizzle,
React and your own code come on top.

```sh
pnpm bench:browser --rows 100000
```

It packs the package, builds [a small page](../test/bench/browser/page.tsx), and takes a
minute or two.

## What a network adds

From a laptop to the deployed [test Worker](../test/live/README.md) and back, on
24 December 2026, with 0.3.0-beta.1:

| | 1 device | 100 devices | 1,000 devices |
| --- | --- | --- | --- |
| Half of the writes reached a device within | 0.1 s | 0.1 s | 0.3 to 0.4 s |
| Half of the writes reached the last device within | 0.1 s | 0.2 to 0.3 s | 1.0 to 1.3 s |

One write in twenty took up to 4 seconds to reach the last of 1,000 devices. One laptop held
every socket, so these times are its own as much as the object's.

## What grows

The engine alone, in one Node process with SQLite in memory. These numbers say where the
work is, not how long a person waits.

| | |
| --- | --- |
| Someone's change arrives while 1, 100 or 1,000 of your own writes wait | 0.14, 7.5, 65 ms |
| One change filtered and sent to 1, 100 or 1,000 sockets that see every row | 0.11, 2.0, 24 ms |
| The same to 1, 100 or 1,000 sockets that each see rows of their own | 0.12, 6.3, 65 ms |
| A device comes back after 1, 500 or 5,000 changes | 0.12, 2.3, 23 ms |

- **Many waiting writes are the slowest case.** Each change from the server undoes them and
  runs them again ([writes](./writes.md)). A saved replica takes 1,000 of them unless you
  set another number.
- **Rows of their own cost more than shared ones**, as the object asks the rule once for
  each person.

```sh
pnpm bench
```

`--out` keeps the numbers, and `--compare` names what is 20% slower than numbers you kept.

## Is anything lost?

Three tests ask that. Each stops again and again, and compares every replica, row by row,
with what the server would send a new device.

**On Cloudflare**, four devices write to a deployed Worker while a script cuts their
connections and deploys new code:

| Run | How long | Writes | Connections cut | Deploys | Lost |
| --- | --- | --- | --- | --- | --- |
| 24 December 2026, 0.3.0-beta.1 | 8 minutes | 1,295 | 85 | 3 | Nothing |
| 26 December 2026, 0.3.0-beta.3 | 3 h 26 min | 6,517 | 391 | 3 | Nothing |
| 27 to 29 December 2026, 0.3.0-beta.3 | 12 h 29 min | 23,137 | 1,416 | 12 | Nothing |
| 29 to 30 December 2026, 0.3.0-beta.4 | 24 h | 44,683 | 2,752 | 23 | Nothing |
| 30 to 31 December 2026, 0.3.0-beta.4 | 24 h | 44,688 | 2,786 | 23 | Nothing |
| 31 December 2026 to 2 January 2027, 0.3.0-beta.4 | 24 h | 44,916 | 2,827 | 23 | Nothing |

The last three finished their 24 hours. The two before them were meant to as well: one ended when
the laptop that ran it went to sleep, and the other was stopped for the next version. Time that
the laptop slept isn't counted. **Four runs of 24 hours have to pass before 1.0**, and each will
be in this table however it ends.

```sh
pnpm live --local --soak 5 --every-ms 300 --rest-minutes 0.5
```

That is a short one against your own machine. [The test Worker's page](../test/live/README.md)
says how to deploy one and what it costs.

**In a simulation**, made-up people write, lose the network, close tabs, change roles and
restore backups, in an order drawn from a number, so that a failure can be repeated. Every
change to Rowtide has to pass 1,000 such runs, and an hour of new ones follows each night. To
know that it would notice, 128 faults are planted in the engine, one at a time, and it has to
catch each.

```sh
pnpm sim && pnpm sim --mutants
```

**In real browsers**, the examples are used by two people, with the connection cut for
real, in Chromium, WebKit and Firefox. [Test your own application](./testing.md) the same
way.

## What this doesn't say

- **One fast machine.** A phone is several times slower. Measure on the one you care about.
- **Small rows.** An item here is about 40 characters.
- **Nothing about other engines.** Different data, servers and moments can't be put in one
  table.
