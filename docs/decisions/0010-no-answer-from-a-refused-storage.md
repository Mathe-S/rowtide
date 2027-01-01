# 0010 · An object whose storage refuses gives no answer

0.3.

**Choice.** When a write fails and the object's storage refuses every statement, as
Cloudflare's does past an account's spending limit, the object closes the socket with a
code that says to try later, and drops what still comes on it. It asks the storage
itself (`storageRefuses`), with a statement that changes nothing, and doesn't go by the
text of an error.

**Instead of**

- *An error with the write's ID and a code of its own.* To every device that is out
  there an error with an ID is a refusal: it undoes the write and forgets it. A closed
  socket has each of them send it again.
- *No answer, on an open socket.* The write would wait until that socket closes for
  another reason, and the ones behind it would run ahead of it.

**Why what comes behind it is dropped.** The platform delivers the messages that were on
their way as the socket closed. If the storage works again by then, a later write would
run before the one that it may build on.

**Why the replica goes on.** A device that is online reads from the server once its
socket has been down for five seconds. Here the server has no answer, and the replica
has one. The code tells the two apart.

**Costs.** One failed write closes the socket for all of them. Once the storage works
again it takes up to 30 seconds, the longest backoff, until the device is back.
