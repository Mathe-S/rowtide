# 0001 · Changes come from a log, and a list of IDs is the fallback

Recorded for 0.3; so since the first release.

**Choice.** Triggers log which rows each commit wrote, never their values. A
device gets those rows as they are now. When the log can't say what a person
should hold, the object sends the IDs they may hold, and the device drops
the rest and asks for what it lacks. That happens when the log is pruned,
and when a write to one table changes who sees the rows of another.

**Instead of**

- *Logging values.* It would replay each change exactly, and keep what a
  person may no longer see in a second place, to be filtered by the rules of
  another day.
- *Remembering what each device holds.* Removals would be exact, for state
  per device in every object, and a second truth to keep right.

**Costs.** A device never sees the states between two versions. A list is
as long as the table for that person ([0004](0004-lists-among-parents.md)
shortens the common ones).
