# @molecule/app-locales-oauth-buttons

## 1.2.0

### Minor Changes

- Add Slack OAuth provider support, logo, brand styling, and translations.

## 1.1.0

### Minor Changes

- Each language can be imported on its own, as `<package>/<code>.js`.

## 1.0.7

### Patch Changes

- Translate "Continue with {{provider}}" into every language; provider names stay as their brands write them.

## 1.0.6

### Patch Changes

- A provider without a built-in label now renders through one fallback translation key that passes the provider name as a placeholder, instead of a translation key built at runtime. The locale bond adds that key in every language.

## 1.0.5

### Patch Changes

- The published package no longer includes its compiled tests.

## 1.0.4

### Patch Changes

- Translates values that still read English in other languages.

## 1.0.3

### Patch Changes

- f58e283: Ship a lazy per-language `loader.js` entry with every companion locale bond, load companion bonds on demand instead of all at once, precache only the app shell, and let bundlers drop unused UI components.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/app-i18n@1.0.1
