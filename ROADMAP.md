# Roadmap

Rowtide is in alpha. This is what stands between it and a beta. Each item
has an issue where the design is discussed.

| Work | Why | Issue |
|---|---|---|
| ~~Save waiting writes in the replica~~ | Done in 0.2: they outlive the browser | #1 |
| ~~Public tests in three browsers~~ | Done: the engine's tests are here, and CI runs Chromium, WebKit and Firefox | #2 |
| Guides whose code compiles and whose claims are checked | Most guides were drafted from the source and not yet read end to end | #3 |
| A tab of a newer build beside a tab of an older one | It does not report its replica as current until the older tab closes | #4 |

Not planned before the beta, and why:

- **Another backend.** Durable Objects are part of the design.
- **Merge semantics.** Writes replay in server order; the last one wins.
- **A kit that shrinks what a host writes.** Its shape should come from a
  second application.
- **One word for "copy" and "replica".** A rename of every public name, to
  do once before 1.0.
- **An independent security review.** Wanted; it needs a reviewer from
  outside the project.

The beta is `0.2.0-beta.0`. 1.0 waits for a review of the API.
