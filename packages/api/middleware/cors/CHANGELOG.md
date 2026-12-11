# @molecule/api-middleware-cors

## 1.2.0

### Minor Changes

- Add mobile Capacitor runtime and publishing support: opt-in Android Capacitor CORS origin, native FCM/APNs push routing, native device-toggle registration, and iOS/Android Fastlane GitHub Actions workflow generation.

## 1.1.0

### Minor Changes

- Share strict default origin configuration across Express and Hono.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/api-bond@1.0.1
  - @molecule/api-secrets@1.0.1
