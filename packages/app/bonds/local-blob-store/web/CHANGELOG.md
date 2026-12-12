# @molecule/app-local-blob-store-web

## 1.0.1

### Patch Changes

- Default `createProvider()` `namespace` to `'molecule'` when omitted so zero-argument bond wiring compiles and works out of the box while still validating explicit values.

## 1.0.0

- Initial release of the browser OPFS and IndexedDB binary blob store provider with dedicated worker back-pressure, verified writes, copy fallback, and `/testing` memory provider.
