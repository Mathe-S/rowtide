# Threat model

Who Rowtide trusts with what, what each party can try, and what stops it.
It is for someone deciding whether to use Rowtide, and for
[someone reviewing it](../SECURITY.md#what-to-look-at). What a host must do
itself is in [Auth and visibility](auth-and-visibility.md#who-does-what).

## What is protected

1. **Rows and columns.** A person's devices get those the rules give their
   role, and drop them once the server says so.
2. **Writes.** Each runs at most once, as the person who made it, and its
   maker learns how it ended.
3. **Tokens.** A session token goes to the application's own server alone.
4. **The object.** One caller can't make it unusable for the others at little
   cost to themselves.

## Who is trusted with what

| Party | Trusted with | Not trusted with |
| --- | --- | --- |
| Your server's code: `verify`, `roleOf`, rules, methods | Everything. A rule that grants too much is applied as written | |
| The object's storage and Cloudflare | Rows, receipts, the log | |
| Your page's code, and every script on its origin | The person's token, their replicas and their writes | Any other person's rows on the server |
| A signed-in person and their device | Their own rows and writes | Their role, their identity, a row ID, a version, the time |
| Someone who uses the same browser profile later | Nothing, but see [below](#what-isnt-stopped) | |
| Someone with a socket but no valid token | Nothing | |
| Another site in the same browser | Nothing | |

The last line of defence is always the object. The replica, the shared
worker, the checks a method makes in the browser: all of them are the
person's own machine, and exist for speed.

## What each can try

### A signed-in person with a changed client

They can send any message, in any order, at any rate.

- **Claim another role, person or object.** The role comes from your rows and
  the caller from your token check. The `schema` label, `version` and `life` a
  device sends choose only between a snapshot and a catch-up; every row and ID
  in either is filtered for the verified caller.
- **Ask for rows by ID.** `rows` answers a row they may not hold as it answers
  one that doesn't exist. A table without a rule is refused.
- **Name parts that aren't theirs.** A [scope](scopes.md) narrows what the
  rules give and never widens it.
- **Send a write twice, or another's.** Receipts are kept per person
  (`identity`). The same ID again gets the first answer. A write older than the
  receipts is refused.
- **Lie about the time.** A write's `now` decides whether it is too old. A
  method that must know when something happened uses the server's clock.
- **Send nonsense.** Every message is parsed before anything is read: unknown
  kinds, wrong types and too many IDs are refused.
- **Send a lot.** IDs per message, scopes, pages and the length of a write's ID
  have limits ([protocol](protocol.md)), and the kit's object limits the size of
  a call and a message ([`maxCallBytes`](kit.md#the-durable-object)). One socket
  gets 20 whole answers in a row and then one every two seconds. A new socket
  starts over, and nothing limits calls, snapshots or sockets per person. Put
  such a limit before the object, as [the demo](../examples/demo/worker.ts)
  does.

### A person whose access ended

- **Keep the socket open.** Their role is derived again at every commit, `sync`
  and `rows`. Without one the device is told `forbidden` and deletes its
  replica.
- **Stay offline.** They keep what they had. Nothing can reach a device that
  doesn't connect.
- **Change the client so it keeps the rows.** They could have copied them
  before. Rules decide what is sent from now on, not what someone remembers.

### Another person at the same browser

- **Read the last person's rows.** Signing out, and another person signing in,
  delete the replicas and their waiting writes. If the browser is closed
  before that finishes, or another worker still has the files, a record makes the
  next visit finish it. A browser without `localStorage` keeps no record.
- **Have a write sent as themselves, or as the last person.** A waiting write
  names who made it, and is sent only under a token of that person. If that
  token can't be had any more, the write ends and its maker's page hears so.

- **Follow the session from their own tab, left open.** The shared worker tells
  a tab about an object, and answers it, only while the tab's person is the
  session's.

### Another site, or a page that embeds yours

- **Open a socket or call a route with the person's cookies.** Rowtide sends no
  cookies and reads none: the token travels in the socket's subprotocol and in
  `Authorization`, which another site can't set for them.
- **Read replicas.** The private file system, the workers and the locks belong
  to the origin.

### A server message that isn't what it should be

A bug or a misrouted object could name another address for the snapshot. Every
path goes through `snapshotUrl` before a token goes with it, and
[`sameOriginUrl`](auth-and-visibility.md#paths-tokens-and-the-wire) keeps it on
your origin and under your prefix.

## What isn't stopped

- **A script running on your page's origin** can do all the person can: read
  the replicas, take the token, make writes. A content security policy and care
  with dependencies are yours. Two applications on one origin can read each
  other's replicas.
- **Someone with the unlocked device or its disk.** Replicas aren't encrypted.
  Until the person signs out, whoever opens that browser profile can read them.
- **What rules don't hide**: the schema, table names, that something changed,
  and some row IDs ([the list](auth-and-visibility.md#what-rules-dont-hide)).
- **What your own code returns.** Rules filter replicas and the kit's queries. A
  mutation, a query with `server: true`, a route of yours and every method of an
  object without the kit return what their code returns.
- **A person who opens many sockets or calls very often**, without a rate limit
  of yours.
- **Cloudflare**, or anyone who gets into your account.

## Who has looked

No independent person or company has reviewed Rowtide. What has been done,
with its findings, is in [SECURITY.md](../SECURITY.md#reviews).
