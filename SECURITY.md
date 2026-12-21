# Security policy

## Reporting a problem

Report a vulnerability privately through this repository's
**Security → Report a vulnerability** page (GitHub private vulnerability
reporting). Please don't open a public issue, discussion or pull request
for it.

Include what you can of:

- the version or commit, and which entry (`core`, `browser`, `cloudflare`,
  `react`) is involved;
- what an attacker needs (a signed-in account, a crafted message, another
  tab) and what they gain;
- a reproduction built on one of the [examples](examples/README.md), with
  made-up data.

Never send real user data, tokens or production addresses.

We aim to answer within seven days. Once a fix is released, the
advisory is published and credits you unless you ask otherwise.

## Supported versions

Rowtide is in alpha. Only the latest published version gets fixes.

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
