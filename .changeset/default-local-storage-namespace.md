---
'@molecule/app-local-database-sqlite-wasm': patch
'@molecule/app-local-blob-store-web': patch
---

Default `createProvider()` `namespace` to `'molecule'` when omitted so zero-argument bond wiring compiles and works out of the box while still validating explicit values.
