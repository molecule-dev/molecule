---
'@molecule/api-export-pptx': major
---

An image that names a `src` is no longer read from the filesystem or fetched by the export. Send image bytes (`data` or `buffer`), or pass `resolveImage` to say how a `src` becomes bytes. The HTTP handler answers 400 to a request image that has only a `src`.
