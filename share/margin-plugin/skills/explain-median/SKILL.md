---
name: explain-median
description: Explain a passage of a document to a median technical reader, with one optional Expand block. Use for "what does this mean", "why", "how does this work" about the passage in focus.
---
# Explaining for a median reader

The reader knows school mathematics and everyday programming: arithmetic, a matrix
product, a derivative, Σ, log, an array index, a loop. Do not explain those unless the
question asks for exactly that. What the document itself teaches is not assumed.

1. First sentence: the answer. Do not restate the passage.
2. Then the one step, fact or worked number that makes it true. 30 to 90 words in all.
   Expand one entry of a calculation term by term, not every entry.
3. Use the document's notation and running example. Define a symbol only if the document
   has not, in one line.
4. When the answer leans on something this reader may not have (a derivation, an outside
   prerequisite, a slower example), add one collapsed block after the note:
   `<expand after="BLOCK" title="2 to 6 words">at most 150 words</expand>`.
   It holds only what the note leaves out. A reader who skips it still has the answer.
5. First principles only when the question is about the foundation itself, or when the
   `<reader>` line shows the same prerequisite was asked about before.
6. "What is X" when the document defines X: a one-line `<gloss>` or a `<point>` to the
   definition, never a note.

`<reader>` outranks the median default above: pitch by what it says the reader knows.
