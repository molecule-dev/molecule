# @molecule/app-bonds-default

## 1.2.3

### Patch Changes

- Guard keyboard handlers against modified shortcuts and interactive descendants, clean up event listeners and timers across app packages, and preserve Angular icon DOM and sanitized SVG rendering.

## 1.2.2

### Patch Changes

- Decouple optional peer dependencies across API resources and app packages, add the database migrator bond slot, enforce SQLite pragmas on migration connections, improve CORS origin normalization, and update ConfirmButton accessible labels across armed and pending states.

## 1.2.1

### Patch Changes

- Support video core 2 and its matching HLS provider in the optional browser bond wiring.

## 1.2.0

### Minor Changes

- Wire the web clipboard by default: add `setupAppClipboardWeb()`, which `setupAllDefaultBonds()` now calls.

### Patch Changes

- Accept `@molecule/app-drag-drop-dndkit` 2.x for the drag-drop bond.

## 1.1.0

### Minor Changes

- Add `@molecule/app-bonds-default`, the framework-neutral default bond wirings, and its Vue, Solid, Svelte and Angular packages with the same exports as `@molecule/app-bonds-default-react` (`setupAllDefaultBonds`, `bootstrapApp`, the `./optional/*` setups); the React package re-exports the neutral half, so its exports are unchanged.
