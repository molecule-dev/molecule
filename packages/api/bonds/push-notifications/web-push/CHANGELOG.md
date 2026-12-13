# @molecule/api-push-notifications-web-push

## 1.2.0

### Minor Changes

- Harden authentication sessions, payment verification ownership, Web Push SSRF checks, health probe detail redaction, rate-limit scope isolation, SQLite permissions, PostgreSQL SSL URL detection, and push service-worker redirect sanitization.

## 1.1.0

### Minor Changes

- `send` and `sendMany` take optional `SendOptions` (`ttl`, `urgency`, `topic`), sent to the push service as the Web Push TTL, Urgency and Topic headers.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/api-bond@1.0.1
  - @molecule/api-push-notifications@1.0.1
  - @molecule/api-secrets@1.0.1
