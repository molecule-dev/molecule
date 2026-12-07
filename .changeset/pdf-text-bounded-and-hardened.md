---
'@molecule/api-document-text-pdfjs': patch
---

A document is opened with pdf.js's WebAssembly image decoders switched off, only the pages that can be returned are read instead of the whole document, and the document is closed after each extraction.
