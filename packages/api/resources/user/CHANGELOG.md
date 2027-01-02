# @molecule/api-resource-user

## 1.15.10

### Patch Changes

- Report all independent class-name remedies in a single lint pass, normalize edit replacement arguments with conflict rejection, add configurable booking authorizers and atomic status transitions, and update package documentation.

## 1.15.9

### Patch Changes

- Promote behavioral guarantees, error handling, and integration handoff contracts into package documentation.

## 1.15.8

### Patch Changes

- Add dependency-isolated annotated static publishing (`./annotated`) and margin-notes Playwright assertions (`./testing`), fix mobile margin-notes scroll and light-theme dark-OS contrast, and clarify core AI, resource, routing, editor, and ClassMap contracts.
- Preserve summary provider cache identity through decoration, add configurable summary validation policies and optional peer metadata on annotated static-site publishing, expand margin-notes Playwright assertions, and refine subpath dist-read guidance.
- Make `@molecule/app-theme-css-variables` lazy and CSP-safe, allow navigation-only paths in `prefer-generated-resource-clients`, capture structured Playwright check observations in `@molecule/api-ai-tools`, align `@molecule/api-static-site/annotated` provider types and document-level provenance deduplication, return structured measurements from `@molecule/app-margin-notes-html/testing`, and sync subpath and resource operation-map docs.

## 1.15.7

### Patch Changes

- Fix desktop gutter offset alignment and omit empty note kind switches in margin-notes-html, add ordered fallback providers, prompt provenance, and AbortSignal cancellation to strict summarization, and document built-in user auth status codes.

## 1.15.6

### Patch Changes

- Document concise behavioral guarantees and compact Quick Start examples in package references.

## 1.15.5

### Patch Changes

- Clarify option contracts, layout behavior, and runnable Quick Start documentation.

## 1.15.4

### Patch Changes

- Document mounted HTTP routes, query parameters, and response payload shapes in the package overview reference.

## 1.15.3

### Patch Changes

- Clarify README overview documentation formatting for retry behavior.

## 1.15.2

### Patch Changes

- Document exact limits, defaults, return shapes, and runtime contracts in module-level JSDoc.

## 1.15.1

### Patch Changes

- Clarify package Quick Starts, configuration options, CSS custom properties, and browser behavior documentation.

## 1.15.0

### Minor Changes

- Upgrade default two-factor recovery codes to 20 characters with keyed HMAC-SHA256 hashing (configurable via `recoveryCodeLength` and `recoveryCodeSecret` with backward-compatible verification), export standalone `verifyUserTwoFactor`, add `requireTwoFactorOnDelete` to `handlers.del`, and add `acquireUserLock` with active-transaction lock safety.

## 1.14.0

### Minor Changes

- Harden password reset, two-factor authentication, login, and password update with per-user transaction locking, encrypted TOTP secrets, single-use recovery codes, non-blocking reset mail dispatch, per-account/recipient/global reset caps, and extensibility hooks.

## 1.13.2

### Patch Changes

- Persist the initiating OAuth provider in a first-party cookie alongside sessionStorage, adopt sessions during in-flight auth initialization, and improve mobile popup fallback recovery.

## 1.13.1

### Patch Changes

- Harden HTML sanitization budgets, IPv6/pinned-IP SSRF guards, email validation performance, public status-page field redaction, SSR DOMPurify fail-closed behavior, and default production sourcemap output.
- Updated dependencies
  - @molecule/api-uptime@1.1.1

## 1.13.0

### Minor Changes

- Harden authentication sessions, payment verification ownership, Web Push SSRF checks, health probe detail redaction, rate-limit scope isolation, SQLite permissions, PostgreSQL SSL URL detection, and push service-worker redirect sanitization.

## 1.12.1

### Patch Changes

- Guard non-string credentials and bcrypt password-length errors in user auth handlers without orphaning rows, and guard out-of-range timestamps before calling `toISOString()` across payment, e-signature, wearable, and crypto price bonds.

## 1.12.0

### Minor Changes

- Mount the default user routes on Fetch servers and support asynchronous session signing.

## 1.11.11

### Patch Changes

- An OAuth profile image is downloaded from public addresses only. Each redirect is judged before it is requested, and the connection is made to the address that was judged, so a profile image URL cannot make this process request your network.

## 1.11.10

### Patch Changes

- Decouple optional peer dependencies across API resources and app packages, add the database migrator bond slot, enforce SQLite pragmas on migration connections, improve CORS origin normalization, and update ConfirmButton accessible labels across armed and pending states.
- Support optional per-call windowMs and max overrides in rate-limit consume() and use them in auth rate limiting without mutating global provider configuration.

## 1.11.9

### Patch Changes

- Provide database hooks that remove comment threads when their user or article is deleted.
- Use Node's native `crypto.randomUUID()` instead of the third-party `uuid` package.
- Remove redundant keys and indexes from resource setup SQL and index articles by author and descending update time.

## 1.11.8

### Patch Changes

- Clarify that `JWT_PRIVATE_KEY` is required in production (fails fast when unset) and auto-generates only in development.

## 1.11.7

### Patch Changes

- Fail fast on missing production JWT keys, rate-limit user signup, add foreign keys and composite browse/tag/comment indexes, cap article list limits, and support optional extensible article metadata.

## 1.11.6

### Patch Changes

- Fail closed on unregistered polymorphic resource types when access policies are active, and automatically hydrate public author profiles on article and comment responses when `@molecule/api-resource-user` is loaded.

## 1.11.5

### Patch Changes

- Handles malformed OAuth cookies and preserves nullable profile email values in the type contract. Requires `@molecule/api-resource` 1.3.0 or later.

## 1.11.4

### Patch Changes

- Publishes the changes listed under the previous version, which was not released to npm.

## 1.11.3

### Patch Changes

- b180971: Logging out or deleting a device now refuses that session's token on the very next request, instead of after the session cache expires.
- The push public-key route and the payments locale peer are marked optional, so a project without push or payments mounts and installs neither.

## 1.11.2

### Patch Changes

- Scaffolds mount the password reset, two-factor and plan routes only when an email, two-factor or payments provider is installed.

## 1.11.1

### Patch Changes

- `GET /users/me` also returns the user as `user`, the shape sign-up and log-in return.

## 1.11.0

### Minor Changes

- The session cookie no longer authenticates a write that another site started; `verifyMiddleware({ trustedOrigins })` and `APP_ORIGIN` list origins that may.

### Patch Changes

- Password reset answers 501 `user.error.passwordResetUnavailable` when no email provider is bonded, instead of reporting success.

## 1.10.4

### Patch Changes

- Ship editable Express account routes for scaffolds with the native account contract; Express is now a peer dependency.

## 1.10.3

### Patch Changes

- Every error and label these packages show has one English text that matches its locale bond and is translated in every supported language; values are passed as {{placeholders}} instead of being written into the English.

## 1.10.2

### Patch Changes

- Every error message the conversation, project and user resources return is now translated in all supported languages, with one English default per key.

## 1.10.1

### Patch Changes

- Rejections that were discarded silently are now logged, or kept as commented no-ops where ignoring them is correct.

## 1.10.0

### Minor Changes

- Add batched public profile and follow-state reads for collection responses.

### Patch Changes

- Discard inherited cookie sessions before verifying credentials on header-only mounts.

## 1.9.0

### Minor Changes

- Add `createAccount`, `signIn`, `checkPassword` and `issueSession`: account and session functions for routes an app writes itself.

## 1.8.8

### Patch Changes

- Document that `verifyMiddleware` never answers a request itself: one it cannot authenticate continues without a session.

## 1.8.7

### Patch Changes

- Report misplaced login credential envelopes as a body contract error with endpoint and request adapter guidance.

## 1.8.6

### Patch Changes

- Align generated API documentation with source declarations and signatures.

## 1.8.5

### Patch Changes

- Clarify session storage configuration and document account-envelope adapters.

## 1.8.4

### Patch Changes

- Default custom authorization schemes to header-only sessions while allowing explicit cookie opt-in.

## 1.8.3

### Patch Changes

- The README lists every member of long type declarations and keeps long descriptions whole.

## 1.8.2

### Patch Changes

- Document the generated app-auth bond as the configured client for the API contract.

## 1.8.1

### Patch Changes

- Preserve authored TypeScript declarations in generated API documentation.

## 1.8.0

### Minor Changes

- Add idempotent server-side account provisioning with credential-preserving recovery.

## 1.7.5

### Patch Changes

- Clarify public API usage and configuration.

## 1.7.3

### Patch Changes

- Clarify reuse of signup and login handlers for custom API envelopes.

## 1.7.2

### Patch Changes

- 19ba848: Correct the session payload field documentation.

## 1.7.1

### Patch Changes

- 2050c5b: Boot without the optional payments peer installed: payment helpers load on use instead of at import, and the email/password re-authentication contracts are documented.

## 1.7.0

### Minor Changes

- 56e9245: Handler factories accept an optional `schema` and default it to the package's `propsSchema`; the package docs now show the supported construction and the exact sign-up/sign-in statuses.

### Patch Changes

- 26f22d7: Document how to reshape a handler's success body: the session token is `result.body.accessToken`, and `props`/`user` are the safe, secret-stripped user fields.

## 1.6.0

### Minor Changes

- 0e1561e: Add `AUTH_SCHEME` / `verifyMiddleware({ scheme })` and a `GET /users/me` `accessToken`, and keep the caller's own session when the password changes.

## 1.5.7

### Patch Changes

- 6e60d60: - `@molecule/api-resource-api-key`: the setup SQL now ships at `src/__setup__/api_keys.sql`, the path its README states.
  - `@molecule/api-resource-article`: the README names `src/__setup__/` as the directory its four setup SQL files ship in.
  - `@molecule/api-resource-device`: the setup SQL now ships at `src/__setup__/devices.sql`, the path its README states.
  - `@molecule/api-resource-firmware`: the README names `src/__setup__/firmware.sql` as the setup SQL path.
  - `@molecule/api-resource-journal-entry`: the README names `src/__setup__/journal_entries.sql` as the setup SQL path.
  - `@molecule/api-resource-payment`: the setup SQL now ships at `src/__setup__/payments.sql`, the path its README states.
  - `@molecule/api-resource-status-page`: the setup SQL now ships under `src/__setup__/`, the path its README states.
  - `@molecule/api-resource-user`: the setup SQL now ships at `src/__setup__/users.sql` and `src/__setup__/usersSecrets.sql`, the paths its README states.

## 1.5.6

### Patch Changes

- 5f74674: `authorization.set()` refuses to mint a session without a `deviceId`. The global `verifyMiddleware` exposes a session only when its payload carries a device id naming an active `devices` row, so a token signed without one was handed to the client and then answered 401 on every request, with nothing said at sign-in. It now throws, naming the missing field and the call that supplies it: `get<DeviceService>('device')?.createOrUpdate(userId, deviceName)`, which resolves to the device id string. The sign-in sequence — device, then session — is documented on `set()` and in the package's module docs, with the typed calls for both steps.

## 1.5.5

### Patch Changes

- 5264569: The package reference now states that `handlers.*` return `{ statusCode, headers?, body }` and never write to `res`, with the three lines that apply a result when a handler is called directly.

## 1.5.4

### Patch Changes

- `sign()`'s reference and `authorization.set()`'s now state how a session token reaches a JSON response body — `authorization.set(req, res, { userId, deviceId })` returns it, and `verifyMiddleware({ allowCookieSession: false })` keeps the cookie off — and that an app has exactly one bonded JWT provider (keys from `JWT_PRIVATE_KEY`/`JWT_PUBLIC_KEY`, no `JWT_SECRET`), so replacing it changes every token the app and its packages mint and verify.

## 1.5.3

### Patch Changes

- 733afff: The package reference now names the two tables it owns — `users` (props only, no password column) and `usersSecrets` — and the key that joins them: `usersSecrets.id` is the user's id, never a fresh uuid. It also names the handlers to call for signup, login and password changes instead of hand-writing both rows.

## 1.5.2

### Patch Changes

- 94a72bd: `verifyMiddleware({ allowCookieSession: false })` now turns the session cookie off in both directions: `set()` no longer writes the `token` / `sessionId` / `mol_auth` cookies for a token-only request, and a token-only mount drops a session an earlier, laxer mount resolved from the cookie (a header-resolved session is untouched).

## 1.5.1

### Patch Changes

- fc8dd5a: The `set` docs say a session token needs a real device row on every sign-in path.

## 1.5.0

### Minor Changes

- 0ed89f7: Usernames are stored as sent or refused (letters, digits, `.`, `-`, `_`), a body nested under `user` gets its own error, `verifyMiddleware({ allowCookieSession: false })` makes an API token-only, and `utilities.stripSensitiveUserColumns` is exported.

## 1.4.14

### Patch Changes

- 60d0840: The README documents every export with its signature, parameters and return value, namespace members included.

## 1.4.13

### Patch Changes

- 417b24b: Documents that a session token needs an active device row, and how to mint one.

## 1.4.12

### Patch Changes

- 29e9bc0: Documents that a hand-written logout must call `invalidateDeviceExistsCache` after deleting the device row.

## 1.4.11

### Patch Changes

- 401afac: The session middleware also reads `Authorization: Token <jwt>`, not only `Bearer`.

## 1.4.10

### Patch Changes

- 9247837: Test coverage hardening only: the squatter-data wipe handler's tests now assert the stored hash is never used. No runtime change.

## 1.4.9

### Patch Changes

- 0dbfaff: Login now refuses the request, instead of issuing a session, when two-factor authentication is enabled for an account but no two-factor secret is stored.
- 5844509: Log in now runs the same dummy password comparison (and records the failure) when an account exists but its secrets row is missing.
- be066d7: Log in now derives its dummy password hash once per process even when several invalid-credential requests arrive at the same time, instead of running one full-cost hash per concurrent request.

## 1.4.8

### Patch Changes

- 4e6bd12: Logging in with a password reset link now applies the same one-hour validity gate as the reset confirmation itself (a future-dated timestamp is refused, so the login path is no longer the looser gate for the same credential), and the login analytics event reports the credential that actually authenticated when a request carries both a password and a reset token.
- ab5eb98: Password resets submitted through the emailed link are consumed atomically, and logging in with a reset link no longer spends the link on the two-factor challenge, so the retried request with the 2FA code now succeeds.

## 1.4.7

### Patch Changes

- 9e6fca7: Login 2FA codes, 2FA enable/disable codes and password-reset links are now consumed atomically, so concurrent requests with the same code or link can no longer both succeed.

## 1.4.6

### Patch Changes

- 240411e: Declares its `uuid` dependency.

## 1.4.5

### Patch Changes

- c5e8e42: The password-reset email now links to the reset page when only `APP_ORIGIN` is configured (it used to require `SITE_ORIGIN`), and the link carries the account's email so the reset page can prefill it.

## 1.4.4

### Patch Changes

- dc5c6b6: Account deletion removes the user row first, so a failed delete cannot leave an account without its password.

## 1.4.3

### Patch Changes

- 349bef1: OAuth login now backfills a missing email on an existing account from a provider-verified address (non-destructive: never when another account holds the email; an unverified same-address account is upgraded to verified instead).

## 1.4.2

### Patch Changes

- 67e9ffc: OAuth account creation now claims the provider handle as the username (`vialoh` from GitHub's `vialoh@github`) instead of flattening it into `vialohgithub`; collisions append re-checked numeric then id-based suffixes.

## 1.4.0

### Minor Changes

- 40a3441: `PATCH /users/:id/plan` accepts an optional `quantity`, passed to the payment provider for per-seat plans and clamped to a whole number of at least one.

## 1.3.0

### Minor Changes

- 49f6145: Adds `POST /users/:id/billing-portal/:provider`, which opens the bonded provider's hosted billing portal so a subscriber can update their card, read invoices, and cancel. Returns `{ url }`; an optional `returnPath` sends them back to a specific app page. Requires `@molecule/api-payments` ^1.1.0.

## 1.2.1

### Patch Changes

- 0f378c5: Log-in, sign-up and OAuth log-in responses no longer include secret user columns (confirmation/reset tokens, OAuth material) — the same denylist the self-read endpoints already apply.

## 1.2.0

### Minor Changes

- e404093: `verifyMiddleware` accepts `{ shouldRefreshSession }`, letting an app skip the transparent token re-issue (and its presence hint) for sessions that must not appear signed in. Defaults to current behaviour.

## 1.1.1

### Patch Changes

- 3909f94: `updatePlan` now logs every rejected plan update (with `errorKey` context) and analytics-tracking failures instead of silently swallowing them.

## 1.1.0

### Minor Changes

- OAuth sign-up/login now persists the provider profile: display name (falling back to the email's local part), bio, and the profile image re-hosted as an inline data URI (never a third-party URL). Blank name/bio/avatar are backfilled on later OAuth logins without overwriting user-set values.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/api-bond@1.0.1
  - @molecule/api-config@1.0.1
  - @molecule/api-database@1.0.1
  - @molecule/api-entitlements@1.0.1
  - @molecule/api-i18n@1.0.1
  - @molecule/api-jwt@1.0.1
  - @molecule/api-locales-user@1.0.1
  - @molecule/api-locales-user-payments@1.0.1
  - @molecule/api-password@1.0.1
  - @molecule/api-payments@1.0.1
  - @molecule/api-push-notifications@1.0.1
  - @molecule/api-rate-limit@1.0.1
  - @molecule/api-resource@1.0.1
  - @molecule/api-resource-device@1.0.1
  - @molecule/api-secrets@1.0.1
  - @molecule/api-two-factor@1.0.1
