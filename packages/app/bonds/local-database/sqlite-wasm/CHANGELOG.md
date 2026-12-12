# @molecule/app-local-database-sqlite-wasm

## 1.0.1

### Patch Changes

- Default `createProvider()` `namespace` to `'molecule'` when omitted so zero-argument bond wiring compiles and works out of the box while still validating explicit values.

## 1.0.0

- Initial release of the browser SQLite WebAssembly provider (`opfs-sahpool`, `wa-sqlite` IndexedDB fallback, and in-memory backend) with multi-tab Web Locks coordination, `probe()`, and `/testing` Node SQLite memory provider.
