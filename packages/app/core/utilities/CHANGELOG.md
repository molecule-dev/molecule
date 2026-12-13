# @molecule/app-utilities

## 1.2.0

### Minor Changes

- Add `createLazyStore`, `getRelativeTimeParts` and `<RelativeTime now>`, keyboard shortcut filter/overlay/control guards, custom upload transports with structured error and late-success handling, virtual scroll `scrollMargin`/`initialRect`/test provider support, configurable PWA registration, flexible Vite PWA/plugin options including `precacheAppChunks`, and browser `Notification` feature detection.

## 1.1.2

### Patch Changes

- Harden file size, number, string, query-string, and internal-URL utilities against invalid and edge-case inputs
- Guard invalid dates in `timeAgo` so it returns an empty string instead of `NaN` output, and support an options object with custom `now` and `invalidFallback`.

## 1.1.1

### Patch Changes

- Pass the app's translation function directly to getErrorMessage.

## 1.1.0

### Minor Changes

- Share timed WebVTT parsing for audio and video captions.

### Patch Changes

- Stream AI responses on Expo devices and generate chat message IDs across runtimes.

## 1.0.7

### Patch Changes

- `copyToClipboard()` falls back to the copy command when the Clipboard API refuses a write. `copyToClipboard()` and `readFromClipboard()` are deprecated in favour of `@molecule/app-clipboard`.

## 1.0.6

### Patch Changes

- Preserve authored TypeScript declarations in generated API documentation.

## 1.0.4

### Patch Changes

- 9645fcd: `openUrl` strips leading control characters and spaces before reading the URL scheme, so a target like `\u0001javascript:…` is refused instead of passing as a relative path.

## 1.0.3

### Patch Changes

- bd70b65: `openUrl` now navigates only to http(s) or relative targets — a `javascript:`, `data:` or other scriptable scheme is refused with a `console.warn` and no navigation.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.
