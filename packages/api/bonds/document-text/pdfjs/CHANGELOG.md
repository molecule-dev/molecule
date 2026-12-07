# @molecule/api-document-text-pdfjs

## 1.1.2

### Patch Changes

- A document is opened with pdf.js's WebAssembly image decoders switched off, only the pages that can be returned are read instead of the whole document, and the document is closed after each extraction.

## 1.1.1

### Patch Changes

- Reads document metadata using the PDF SDK field types.

## 1.1.0

### Minor Changes

- ea79b92: New providers for `@molecule/api-document-text`: pdf.js extraction in-process (unpdf, no network) and molecule.dev's hosted extraction, billed to your molecule project.
