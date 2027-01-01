# @molecule/api-push-notifications

## 1.3.1

### Patch Changes

- Promote behavioral guarantees, error handling, and integration handoff contracts into package documentation.

## 1.3.0

### Minor Changes

- Add mobile Capacitor runtime and publishing support: opt-in Android Capacitor CORS origin, native FCM/APNs push routing, native device-toggle registration, and iOS/Android Fastlane GitHub Actions workflow generation.

## 1.2.0

### Minor Changes

- Add `fetchPublicKey()`, which returns the public VAPID key with any provider and asks a provider that keeps its key behind a service (the new optional `PushNotificationProvider.fetchPublicKey`).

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
