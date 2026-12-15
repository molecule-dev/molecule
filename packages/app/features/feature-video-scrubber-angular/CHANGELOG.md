# @molecule/app-feature-video-scrubber-angular

## 1.3.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 1.2.2

### Patch Changes

- Guard invalid timestamps, non-finite numbers, and browser modifier shortcuts across notification-feed, day-timeline, class-schedule, video-scrubber, and video-timeline components

## 1.2.1

### Patch Changes

- Accepts the next major version of the framework binding.

## 1.2.0

### Minor Changes

- Keeps scrubbing when the pointer leaves the filmstrip, until the pointer that started the scrub is released.
- Share pointer ownership with surrounding drag hosts, preserve presses on nested controls, and require `@molecule/app-ui` 1.9 or later.

## 1.1.0

### Minor Changes

- Add the Vue, Solid, Svelte and Angular counterparts of `@molecule/app-feature-video-scrubber-react`: the same exports and props, rendering the same DOM.
