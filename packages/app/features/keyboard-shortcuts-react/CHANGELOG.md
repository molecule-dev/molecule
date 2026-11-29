# @molecule/app-keyboard-shortcuts-react

## 1.1.1

### Patch Changes

- Accepts the next major version of the framework binding.

## 1.1.0

### Minor Changes

- `useKeyboardShortcut` calls the latest committed handler through `useStableCallback` from `@molecule/app-react/render`, so a render React discards never runs; the package now peers on `@molecule/app-react` 4.8 or later.

## 1.0.5

### Patch Changes

- Examples translate through the framework binding's `useTranslation()`, so a component re-renders when the locale changes.

## 1.0.3

### Patch Changes

- cdcdabb: Republished through trusted publishing; no code changes.

## 1.0.2

### Patch Changes

- 55b76aa: Documentation: the usage example registers its key in an app-level namespace.

## 1.0.1

### Patch Changes

- d2d82c2: `useKeyboardShortcut`: register a shortcut with the bonded provider for the life of a component; `mod+` expands to Ctrl and Command.
