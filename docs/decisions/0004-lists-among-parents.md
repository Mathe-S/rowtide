# 0004 · A narrow list names only parents the person was told of

0.3.

**Choice.** With `dependsOn: [on(cards, "cardId")]`, a written card sends a
list of the tags of that card, not of every tag. The list has to say which
cards it is about. It names them only to someone who heard of each in the
same commit's deltas, as a row or as a removal. For anyone else the whole
list goes, which names nobody.

**Instead of** always naming the parents. It is simpler, and tells a person
the ID of a row they never held, and when it changed. IDs can carry meaning,
and the rules promise that a changed row a person can't hold isn't named.

**With `own()`** the hidden parents belong to others and can't change what
this person sees, so they don't force the whole list.

**The whole list goes too** when the device isn't sent the column as it is,
when parents are many, or when the device speaks protocol 1.

**Costs.** A rule whose readers can't hold the parents gains nothing from
`on()` unless it also has a scope.
