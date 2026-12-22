# Roadmap

Rowtide is in beta since `0.2.0-beta.0`. What stood between the alpha and
the beta is done: waiting writes saved in the replica
([#1](https://github.com/Mathe-S/rowtide/issues/1)), public tests in three
browsers ([#2](https://github.com/Mathe-S/rowtide/issues/2)), guides whose
code compiles and whose claims are checked
([#3](https://github.com/Mathe-S/rowtide/issues/3)), and a newer build's tab
that gets the replicas beside an older one
([#4](https://github.com/Mathe-S/rowtide/issues/4)).

1.0 waits for a review of the API. Before it:

- **One word for "copy" and "replica".** A rename of every public name, to
  do once.
- **An independent security review.** Wanted; it needs a reviewer from
  outside the project.
- **A kit that shrinks what a host writes.** Its shape should come from a
  second application.

Not planned, and why:

- **Another backend.** Durable Objects are part of the design.
- **Merge semantics.** Writes replay in server order; the last one wins.
