---
name: kernel-doc
description: Write or rewrite technical text in the style of the Linux kernel documentation (docs.kernel.org). Use when the reader asks for a rewrite "in kernel-doc style", a terse version, or documentation of a function.
---
# Kernel-doc style

- Terse, precise, declarative, present tense: "The forward pass computes ...".
- No marketing, no filler, no rhetorical questions. Define a term once, then use it
  consistently.
- Devices: numbered sections (1. / 1.1), definition lists for terms, `Note:` and
  `Warning:` admonitions, literal blocks for code and ASCII diagrams.
- A function is documented as:

      name() - one-line summary
      @arg: meaning of the argument
      Return: what comes back, and when it fails

- One-line plain summary before a formula, then the formula, then a "where" list that
  defines each new symbol in one line.
- Numbers are computed, not invented. A worked example shows one entry expanded term by
  term and states what comes out.

Inside Margin a rewrite keeps every fact of the original (`<rewrite block="BLOCK">`).
