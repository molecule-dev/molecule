---
'@molecule/app-markdown-marked': minor
---

Fix inline HTML tag spacing in `parseMarkdownBlocks()` plain text extraction and expose `proseText` (excluding `<pre>` code blocks) plus nested `pieces` directly from the token tree.
