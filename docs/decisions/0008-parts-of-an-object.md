# 0008 · A replica's rows are those of its scopes, at one version

0.3.0-alpha.1.

**Choice.** An object too large to hold whole names its parts on the server. A
device follows some of them. What it holds is always what the person may see
within the scopes it holds, at one version. The list of scopes is saved in the
same transaction as the rows it brings or takes, so there is no moment when a
scope is held and its rows aren't.

- A part's rows travel in the `followed` message itself. The socket first gets
  everything up to that version, so the part joins the replica at the version it
  has.
- Scopes are fixed: a name and arguments. They never read the clock.
- The device says which scopes it holds in every `sync`. The object keeps
  them in the socket's attachment, and nowhere else.
- A method that touches a table in parts names what it `needs`. Without it the
  answer comes from the server.

**Instead of**

- *A query as the unit*, as engines do that sync the result of each query. Then
  the server has to know what each device's queries depend on, and run them
  again after every write. Here it asks one condition of the rows a commit
  wrote.
- *A version per part.* Parts could then arrive on their own, and a query over
  two of them would see two moments at once.
- *Sending the rows as deltas and then a mark.* A delta says what changed; a row
  that merely came into a part did not. A device that lost the mark would
  hold rows it has no scope for.
- *Guessing whether an answer is whole.* A replica can't tell a project
  without tasks from one it doesn't hold.

**Costs.**

- When a row is written that none of a device's scopes has, the device still
  hears its ID under `remove`: the object doesn't know whether the row was in
  one of them before. It hears only of rows its role may see. The change log
  would need the old values of every column a scope asks for to do better.
- The scopes are in the attachment, which holds 16 KB. That is where the limit
  of 100 scopes of 100 bytes comes from.
- An object binds at most 100 values in a query, so many scopes are read in
  groups of 20, and a row in two groups is read twice.
