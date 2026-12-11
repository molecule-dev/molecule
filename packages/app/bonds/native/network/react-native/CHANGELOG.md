# @molecule/app-network-react-native

## 1.0.7

### Patch Changes

- Guard keyboard handlers against modified shortcuts and interactive descendants, clean up event listeners and timers across app packages, and preserve Angular icon DOM and sanitized SVG rendering.

## 1.0.6

### Patch Changes

- Types the loaded module with names the real package exports (`NotificationRequest`, NetInfo’s default export, the `StatusBar` class) instead of names only the bundled declarations had.

## 1.0.5

### Patch Changes

- Every error and label these packages show has one English text that matches its locale bond and is translated in every supported language; values are passed as {{placeholders}} instead of being written into the English.

## 1.0.4

### Patch Changes

- Declare the peers this package loads on start-up as required instead of optional.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  These seven native bonds sit one directory deeper than the rest of the fleet
  (packages/app/bonds/native/<category>/<provider>) and were outside both the
  workspaces globs and the publish tooling, so 1.0.0 never reached npm at all.
