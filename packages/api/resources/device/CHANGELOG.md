# @molecule/api-resource-device

## 1.7.0

### Minor Changes

- Skip the in-process per-user mutex when called inside an active database transaction (preventing lock-order deadlocks), align the default PostgreSQL advisory lock key to `molecule:user:<userId>` (configurable via `advisoryLockKey`), and forward per-call `CreateSessionOptions.context` to `beforeCreateSession`.

## 1.6.0

### Minor Changes

- Serialize device session creation and eviction in per-user transactions with post-commit revocation notifications and an `alwaysCreate` option.

## 1.5.0

### Minor Changes

- Add per-scope bucket isolation and IPv6 /64 normalization to in-memory rate limiting, configurable per-user device caps and session hooks to the device service, excludeDeviceId/excludeClientId on realtime user disconnects, and TLS derivation, socket cleanup, onListening, and retryInitialConnect to the PostgreSQL realtime bus.

## 1.4.1

### Patch Changes

- Harden HTML sanitization budgets, IPv6/pinned-IP SSRF guards, email validation performance, public status-page field redaction, SSR DOMPurify fail-closed behavior, and default production sourcemap output.

## 1.4.0

### Minor Changes

- Harden authentication sessions, payment verification ownership, Web Push SSRF checks, health probe detail redaction, rate-limit scope isolation, SQLite permissions, PostgreSQL SSL URL detection, and push service-worker redirect sanitization.

## 1.3.2

### Patch Changes

- Add HTML sanitization and `unknown`-safe `isUuid`, field-level device validation errors, opt-in console activity payload/JSONL output, Mailgun signing/multipart/event webhook helpers, atomic entitlement reserve/release and cross-instance cache invalidation, flexible upload field matchers with memory storage and pre-storage authorization, SSE event IDs/resume/user disconnect/Express middleware/cross-instance bus support, and `@molecule/api-testing/http`.

## 1.3.1

### Patch Changes

- Accept `'web'` alongside `'fcm'` and `'apn'` in `pushPlatform` validation schemas.

## 1.3.0

### Minor Changes

- Expose the same device routes as a portable resource mount.

## 1.2.6

### Patch Changes

- `PATCH /devices/:id` stores only the fields a client may change, each as its schema defines it, and answers 400 for a value of another type instead of storing it. An FCM or an APN push subscription is read as itself; it used to be read as an empty object.

## 1.2.5

### Patch Changes

- Decouple optional peer dependencies across API resources and app packages, add the database migrator bond slot, enforce SQLite pragmas on migration connections, improve CORS origin normalization, and update ConfirmButton accessible labels across armed and pending states.

## 1.2.4

### Patch Changes

- Memoize SQLite search `createIndex()` per active database pool (invalidating on `deleteIndex()` and pool swaps), rate-limit article write routes in `scaffold-router.ts`, and clarify session-revocation purpose in `devices.sql`.

## 1.2.3

### Patch Changes

- Use Node's native `crypto.randomUUID()` instead of the third-party `uuid` package.
- Remove redundant keys and indexes from resource setup SQL and index articles by author and descending update time.

## 1.2.2

### Patch Changes

- Mount device-management routes in new scaffolds that select device management, settings, or push.

## 1.2.1

### Patch Changes

- Publishes the changes listed under the previous version, which was not released to npm.

## 1.2.0

### Minor Changes

- b180971: Logging out or deleting a device now refuses that session's token on the very next request, instead of after the session cache expires.

### Patch Changes

- The push public-key route and the payments locale peer are marked optional, so a project without push or payments mounts and installs neither.

## 1.1.5

### Patch Changes

- `GET /devices/push/public-key` asks a push provider that fetches its key (the molecule.dev hosted bond) instead of answering 503.

## 1.1.4

### Patch Changes

- Every error and label these packages show has one English text that matches its locale bond and is translated in every supported language; values are passed as {{placeholders}} instead of being written into the English.

## 1.1.3

### Patch Changes

- Rejections that were discarded silently are now logged, or kept as commented no-ops where ignoring them is correct.

## 1.1.2

### Patch Changes

- Preserve authored TypeScript declarations in generated API documentation.

## 1.1.0

### Minor Changes

- 0e1561e: Add `AUTH_SCHEME` / `verifyMiddleware({ scheme })` and a `GET /users/me` `accessToken`, and keep the caller's own session when the password changes.

## 1.0.8

### Patch Changes

- 6e60d60: - `@molecule/api-resource-api-key`: the setup SQL now ships at `src/__setup__/api_keys.sql`, the path its README states.
  - `@molecule/api-resource-article`: the README names `src/__setup__/` as the directory its four setup SQL files ship in.
  - `@molecule/api-resource-device`: the setup SQL now ships at `src/__setup__/devices.sql`, the path its README states.
  - `@molecule/api-resource-firmware`: the README names `src/__setup__/firmware.sql` as the setup SQL path.
  - `@molecule/api-resource-journal-entry`: the README names `src/__setup__/journal_entries.sql` as the setup SQL path.
  - `@molecule/api-resource-payment`: the setup SQL now ships at `src/__setup__/payments.sql`, the path its README states.
  - `@molecule/api-resource-status-page`: the setup SQL now ships under `src/__setup__/`, the path its README states.
  - `@molecule/api-resource-user`: the setup SQL now ships at `src/__setup__/users.sql` and `src/__setup__/usersSecrets.sql`, the paths its README states.

## 1.0.7

### Patch Changes

- 5f74674: `DeviceService` is exported from the package root, so the interface a caller writes at the call site — `get<DeviceService>('device')` — can be imported by name rather than re-declared as an inline generic. The `types` namespace export is unchanged.

## 1.0.6

### Patch Changes

- 5264569: The package reference now states that `handlers.*` return `{ statusCode, headers?, body }` and never write to `res`, with the three lines that apply a result when a handler is called directly.

## 1.0.5

### Patch Changes

- 60d0840: The README documents every export with its signature, parameters and return value, namespace members included.

## 1.0.4

### Patch Changes

- 240411e: Declares its `uuid` dependency.

## 1.0.3

### Patch Changes

- dbd0dd1: The list endpoints clamp the `limit` query parameter into 1..500 — an oversized `limit` previously passed through unbounded to the store query (and the device query allowed up to 10000).

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/api-bond@1.0.1
  - @molecule/api-database@1.0.1
  - @molecule/api-i18n@1.0.1
  - @molecule/api-locales-device@1.0.1
  - @molecule/api-resource@1.0.1
