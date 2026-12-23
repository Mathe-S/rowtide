# Help review Rowtide

Rowtide sends each person's rows to their devices and runs their writes. A
fault in it can show someone what they may not see, or lose what they wrote.
One person maintains it, much of its code was written with AI tools, and nobody
independent has reviewed it. Before 1.0 we ask people who like breaking such
things to try.

**It is unpaid.** There is no bounty. We credit you in the advisory and in
[SECURITY.md](../SECURITY.md#reviews), unless you'd rather not.

## Where a fault would hurt most

Take one; an hour on one of these is worth more than a day across all.

| Boundary | The question | Start at |
| --- | --- | --- |
| Rules and removals | Can a role be sent, keep or infer a row or column its rules keep from it? | [visible-rows.ts](../src/cloudflare/visible-rows.ts), [change-log.ts](../src/cloudflare/change-log.ts) |
| The protocol | Can a hostile device make the object expensive, or a device miss a change and still read `current`? | [the protocol](protocol.md), [socket-sync.ts](../src/cloudflare/socket-sync.ts) |
| Writes | Can one run twice, run as someone else's, or vanish without a word? | [writes](writes.md), [link-writes.ts](../src/browser/link-writes.ts), [receipts.ts](../src/cloudflare/receipts.ts) |
| Tokens and sign-out | Can a token leave your origin, or rows outlive the person's session? | [sign-out.ts](../src/browser/sign-out.ts), [session-tokens.ts](../src/browser/session-tokens.ts) |
| Files on the device | What does a crash at the worst statement leave behind? | [replica.ts](../src/browser/replica.ts), [instant-writes.ts](../src/browser/instant-writes.ts) |
| Two builds, many tabs | What do a page, a worker and a file of different releases do to each other? | [hub.ts](../src/browser/hub.ts), [decision 6](decisions/0006-one-release-back.md) |
| The kit | Where the host's duties are ours: routes, tokens, arguments, migrations | [sync-object.ts](../src/drizzle/cloudflare/sync-object.ts), [statement.ts](../src/drizzle/statement.ts) |

The [threat model](threat-model.md) says what each party can try and what we
already know isn't stopped. [Limitations](limitations.md) lists the rest of
what is known.

## How to try

```sh
git clone -b next https://github.com/Mathe-S/rowtide && cd rowtide
```

```sh
pnpm install && pnpm test && pnpm sim
```

`pnpm sim` runs devices, tabs, crashes and deploys against an object, from a
seed, and checks after each that everyone holds what they should
([how](../CONTRIBUTING.md)). A new way to break things there is as welcome as a
fault. The [examples](../examples/README.md) run on your machine.

Please don't test against [the live demo](https://demo.rowtide.dev) or anyone's
application: everything it runs is in the repository.

## How to report

- **A security problem**: privately, through
  [Security → Report a vulnerability](https://github.com/Mathe-S/rowtide/security/advisories/new).
- **Anything else**: [an issue](https://github.com/Mathe-S/rowtide/issues), with a
  failing test or the seed of a simulated run if you have one.
- **You looked and found nothing**: say so too, and what you looked at. It
  tells the next person where to look.
