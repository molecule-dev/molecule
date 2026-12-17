# @molecule/app-version

## 1.2.0

### Minor Changes

- Inject the app version from `package.json` into Vite builds and initialize `createWebVersionProvider()` from it automatically.

## 1.1.4

### Patch Changes

- Guard keyboard handlers against modified shortcuts and interactive descendants, clean up event listeners and timers across app packages, and preserve Angular icon DOM and sanitized SVG rendering.

## 1.1.3

### Patch Changes

- Requires `@molecule/app-i18n` 1.2.0 (`defaultValue_one`) or later, the first release that declares what it uses.

## 1.1.2

### Patch Changes

- Every error and label these packages show has one English text that matches its locale bond and is translated in every supported language; values are passed as {{placeholders}} instead of being written into the English.

## 1.1.1

### Patch Changes

- Preserve authored TypeScript declarations in generated API documentation.

## 1.1.0

### Minor Changes

- getUpdateSummary() returns a one-line summary of what a waiting update brings, and @molecule/app-version/build adds the Vite plugin that writes the release notes it reads.

## 1.0.2

### Patch Changes

- Apply a pending update by reloading only once the new service worker actually controls the page, instead of on a fixed 100ms timer that could reload onto the old cached build.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/app-bond@1.0.1
  - @molecule/app-i18n@1.0.1
  - @molecule/app-logger@1.0.1
