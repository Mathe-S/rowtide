# Security policy

## Reporting a problem

Report a vulnerability privately through this repository's
**Security → Report a vulnerability** page (GitHub private vulnerability
reporting). Please don't open a public issue, discussion or pull request
for it.

Include what you can of:

- the version or commit, and which [entry](docs/api.md) is involved
  (`/cloudflare` or `/drizzle/react`, say);
- what an attacker needs (a signed-in account, a crafted message, another
  tab) and what they gain;
- a reproduction built on one of the [examples](examples/README.md), with
  made-up data.

Never send real user data, tokens or production addresses.

We aim to answer within seven days. Once a fix is released, the
advisory is published and credits you unless you ask otherwise.

## Supported versions

Rowtide is in beta. Only the latest published version gets fixes.

## What counts

Rowtide syncs rows to devices and runs writes for callers the host has
already authenticated. A problem here is one where Rowtide itself:

- sends a role a row or column its visibility rules keep from it;
- keeps rows on a device after the server revoked them or the person
  signed out;
- runs or acknowledges one caller's write as another's;
- sends a session token to an address the host didn't approve, or puts
  one in a URL or a log.

Authentication, authorization of each write and the rules themselves are
the host application's ([what you must do](docs/auth-and-visibility.md)).
A host that grants too much is not a vulnerability in Rowtide, but a rule
Rowtide applies wrongly is.

## What to look at

The [threat model](docs/threat-model.md) says who is trusted with what, what
each party can try and what isn't stopped. [Help review Rowtide](docs/review.md)
has the boundaries where a fault would hurt most, and where each begins in the
code.

## Reviews

**No independent person or company has reviewed Rowtide.** What there is:

| When | Who | What | Found |
| --- | --- | --- | --- |
| December 2026 | AI models, told to break it, each with one boundary and no word from the others | Rules and removals, the protocol, tokens and sign-out, saved files, two builds and many tabs, the kit | 47 findings, each fixed with a test or written down with the reason it stays ([what changed](https://github.com/Mathe-S/rowtide/blob/v0.3.0-beta.0/CHANGELOG.md)) |

A review by AI models finds what models look for. It says nothing of what they
all miss.
