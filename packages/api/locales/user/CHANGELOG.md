# @molecule/api-locales-user

## 1.3.0

### Minor Changes

- Harden password reset, two-factor authentication, login, and password update with per-user transaction locking, encrypted TOTP secrets, single-use recovery codes, non-blocking reset mail dispatch, per-account/recipient/global reset caps, and extensibility hooks.

## 1.2.2

### Patch Changes

- Join suffixes and prefixes to code names and placeholders in Armenian, Basque, Georgian, Hebrew, Korean and Malayalam, and say "call" correctly in Swahili.

## 1.2.1

### Patch Changes

- Translates values that were still in English and keeps quoted placeholders and their suffixes intact.

## 1.2.0

### Minor Changes

- Password reset answers 501 `user.error.passwordResetUnavailable` when no email provider is bonded, instead of reporting success.

## 1.1.4

### Patch Changes

- The published package no longer includes its compiled tests.

## 1.1.3

### Patch Changes

- Every error and label these packages show has one English text that matches its locale bond and is translated in every supported language; values are passed as {{placeholders}} instead of being written into the English.

## 1.1.2

### Patch Changes

- Every error message the conversation, project and user resources return is now translated in all supported languages, with one English default per key.

## 1.1.1

### Patch Changes

- Add the `user.error.twoFactorRequired` message in all 79 languages.

## 1.1.0

### Minor Changes

- 0ed89f7: Usernames are stored as sent or refused (letters, digits, `.`, `-`, `_`), a body nested under `user` gets its own error, `verifyMiddleware({ allowCookieSession: false })` makes an API token-only, and `utilities.stripSensitiveUserColumns` is exported.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/api-i18n@1.0.1
