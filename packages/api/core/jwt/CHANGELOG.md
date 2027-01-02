# @molecule/api-jwt

## 1.1.1

### Patch Changes

- Report all independent class-name remedies in a single lint pass, normalize edit replacement arguments with conflict rejection, add configurable booking authorizers and atomic status transitions, and update package documentation.

## 1.1.0

### Minor Changes

- Support Fetch-native asynchronous signing and verification alongside synchronous JWT providers.

## 1.0.12

### Patch Changes

- Fail fast on missing production JWT keys, rate-limit user signup, add foreign keys and composite browse/tag/comment indexes, cap article list limits, and support optional extensible article metadata.

## 1.0.11

### Patch Changes

- Point the `sign`, `hash` and `compare` docs at the user resource's account functions.

## 1.0.10

### Patch Changes

- The README lists every member of long type declarations and keeps long descriptions whole.

## 1.0.9

### Patch Changes

- Preserve authored TypeScript declarations in generated API documentation.

## 1.0.7

### Patch Changes

- 5f74674: The session guidance now names the typed calls: mint the device id with `get<DeviceService>('device')?.createOrUpdate(userId, deviceName)` — it resolves to the id string, not a row — before `authorization.set(req, res, { userId, deviceId })`.

## 1.0.6

### Patch Changes

- `sign()`'s reference and `authorization.set()`'s now state how a session token reaches a JSON response body — `authorization.set(req, res, { userId, deviceId })` returns it, and `verifyMiddleware({ allowCookieSession: false })` keeps the cookie off — and that an app has exactly one bonded JWT provider (keys from `JWT_PRIVATE_KEY`/`JWT_PUBLIC_KEY`, no `JWT_SECRET`), so replacing it changes every token the app and its packages mint and verify.

## 1.0.5

### Patch Changes

- f7f1460: `sign()` is documented as the low-level signer: a token it mints is not a session, because the app's session middleware accepts a JWT only when its payload also carries a `deviceId` naming an active device row — the doc now names `authorization.set()` in `@molecule/api-resource-user` as the function that mints one the middleware accepts.

## 1.0.4

### Patch Changes

- 60d0840: The README documents every export with its signature, parameters and return value, namespace members included.

## 1.0.2

### Patch Changes

- 7301411: Generated JWT private-key PEM files are now written with owner-only permissions (`0o600`, directory `0o700`), and the legacy-location migration chmods the copied private key down as well.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/api-bond@1.0.1
