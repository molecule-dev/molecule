# @molecule/app-relative-time-angular

## 1.3.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 1.2.0

### Minor Changes

- Add `createLazyStore`, `getRelativeTimeParts` and `<RelativeTime now>`, keyboard shortcut filter/overlay/control guards, custom upload transports with structured error and late-success handling, virtual scroll `scrollMargin`/`initialRect`/test provider support, configurable PWA registration, flexible Vite PWA/plugin options including `precacheAppChunks`, and browser `Notification` feature detection.

## 1.1.3

### Patch Changes

- Add `short`, `narrow`, and `compact` formatting styles (`formatStyle` prop on `RelativeTime`) and safely return an empty string instead of throwing or producing `NaN` on invalid dates.

## 1.1.2

### Patch Changes

- Accepts the next major version of the framework binding.

## 1.1.1

### Patch Changes

- `locale` now defaults to the app's active locale, so the label follows a locale switch; an explicit `locale` still wins. All five framework packages behave the same way.

## 1.1.0

### Minor Changes

- Add the Vue, Solid, Svelte and Angular counterparts of `@molecule/app-relative-time-react`: the same exports and props, rendering the same DOM.
