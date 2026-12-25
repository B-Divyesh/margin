---
name: open-codebase
description: Find and open the code a document passage refers to, in the workspace beside the document. Use for "where is this implemented", "show me the code", "open the file that does this".
---
# Opening the code of a passage

1. Ask Margin first: the `code_links` tool returns the files and line ranges a passage
   names or defines (local, no model call). `search_doc` finds where the document talks
   about a name; `read_block` returns a whole passage.
2. If that finds nothing, use the `margin:code-scout` subagent, or Grep and Glob in the
   workspace root named in `<workspace-state>`.
3. Answer with `<open tab="code" file="PATH" line="N" end="M"/>` and, when the passage
   maps to the code step by step, a `<codelink>` or a walk of 3 to 8 `<step>` ops.
4. PATH is relative to the workspace root. Never invent a file: open only what a tool
   or a search returned.
