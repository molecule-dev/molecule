# @molecule/app-pwa-default

## 1.3.1

### Patch Changes

- Eagerly initialize the install-prompt listener inside `registerPWA()` so early browser `beforeinstallprompt` events are captured automatically in both development and production.

## 1.3.0

### Minor Changes

- Add framework-agnostic PWA install-prompt state and controls to `@molecule/app-pwa-default` and optional `twoFactorToken` to `PasswordResetConfirm` in `@molecule/app-auth`.

## 1.2.0

### Minor Changes

- Add `createLazyStore`, `getRelativeTimeParts` and `<RelativeTime now>`, keyboard shortcut filter/overlay/control guards, custom upload transports with structured error and late-success handling, virtual scroll `scrollMargin`/`initialRect`/test provider support, configurable PWA registration, flexible Vite PWA/plugin options including `precacheAppChunks`, and browser `Notification` feature detection.

## 1.1.4

### Patch Changes

- Guard keyboard handlers against modified shortcuts and interactive descendants, clean up event listeners and timers across app packages, and preserve Angular icon DOM and sanitized SVG rendering.
- Inherit the application font (`var(--font-sans, inherit)`) on the PWA update banner instead of overriding with a hardcoded system font stack.

## 1.1.3

### Patch Changes

- Register the production service worker independently of the app entry, keep registration idempotent, and leave server navigations on the network.

## 1.1.2

### Patch Changes

- The update banner marks itself `aria-busy` while updating instead of adding a CSS class.

## 1.1.1

### Patch Changes

- Keep a first visit open when a window error occurs during service worker installation.

## 1.1.0

### Minor Changes

- The update banner now shows a one-line summary of what the update brings.

## 1.0.5

### Patch Changes

- bdea8c2: A first visit is no longer reloaded when the service worker first takes control; only an update reloads.

## 1.0.4

### Patch Changes

- 726caa8: The service-worker update banner escapes the localized strings it interpolates into its markup, so a `<`, `&` or quote character in a translated string renders as text instead of becoming markup.

## 1.0.2

### Patch Changes

- 6cad76b: Reload only after the new service worker takes control. Clicking "Update" could previously reload before the waiting worker activated, leaving the old cached bundle in place until another refresh.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/app-i18n@1.0.1
  - @molecule/app-logger@1.0.1
