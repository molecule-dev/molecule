# @molecule/api-ci-github-actions

## 1.1.1

### Patch Changes

- Fix expired subscription ownership checks in RevenueCat IAP, add APNs background headers and 401 token refresh in FCM push, and pass Android Gradle signing properties and Play service-account paths in mobile CI workflows.

## 1.1.0

### Minor Changes

- Add mobile Capacitor runtime and publishing support: opt-in Android Capacitor CORS origin, native FCM/APNs push routing, native device-toggle registration, and iOS/Android Fastlane GitHub Actions workflow generation.

## 1.0.4

### Patch Changes

- Fix request validation, error handling, provider compatibility, and peer dependency ranges across API packages.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.
