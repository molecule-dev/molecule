# @molecule/api-testing

## 1.2.0

### Minor Changes

- Add TestResponse.expectJson() and expectJsonResponse() helpers for concise JSON assertions in API tests.

## 1.1.0

### Minor Changes

- Add HTML sanitization and `unknown`-safe `isUuid`, field-level device validation errors, opt-in console activity payload/JSONL output, Mailgun signing/multipart/event webhook helpers, atomic entitlement reserve/release and cross-instance cache invalidation, flexible upload field matchers with memory storage and pre-storage authorization, SSE event IDs/resume/user disconnect/Express middleware/cross-instance bus support, and `@molecule/api-testing/http`.

## 1.0.4

### Patch Changes

- Preserve authored TypeScript declarations in generated API documentation.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/api-cache@1.0.1
  - @molecule/api-database@1.0.1
  - @molecule/api-emails@1.0.1
  - @molecule/api-logger@1.0.1
  - @molecule/api-queue@1.0.1
