# @molecule/app-feature-video-timeline-angular

## 1.4.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 1.3.2

### Patch Changes

- Guard invalid timestamps, non-finite numbers, and browser modifier shortcuts across notification-feed, day-timeline, class-schedule, video-scrubber, and video-timeline components

## 1.3.1

### Patch Changes

- Accepts the next major version of the framework binding.

## 1.3.0

### Minor Changes

- Share the ruler drag and Ctrl-wheel zoom with the web UI kit so nested controls keep their presses.

## 1.2.0

### Minor Changes

- Keeps scrubbing the ruler while the pointer moves anywhere in the window, ends a scrub when it is cancelled or the window loses focus, and leaves a Ctrl-wheel without a vertical delta to the page.

## 1.1.0

### Minor Changes

- Add the Vue, Solid, Svelte and Angular counterparts of `@molecule/app-feature-video-timeline-react`: the same exports and props, rendering the same DOM.
