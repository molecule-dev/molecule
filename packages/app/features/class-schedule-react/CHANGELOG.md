# @molecule/app-class-schedule-react

## 4.2.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 4.1.2

### Patch Changes

- Guard invalid timestamps, non-finite numbers, and browser modifier shortcuts across notification-feed, day-timeline, class-schedule, video-scrubber, and video-timeline components

## 4.1.1

### Patch Changes

- Accepts the next major version of the framework binding.

## 4.1.0

### Minor Changes

- Render with the renderer-neutral elements, so the component also renders on React Native; it peers on `@molecule/app-ui-react` 4.4.

## 4.0.2

### Patch Changes

- Weekday names follow the app's active locale unless an explicit `locale` is passed, and a locale switch updates the headers. The schedule's roles and labels now match its real structure, event titles are announced as each tile's accessible name, and slot and event buttons appear only when a click handler is supplied.

## 4.0.1

### Patch Changes

- Require the `@molecule/app-ui` version that has the ClassMap members these components use.

## 4.0.0

### Patch Changes

- Updated dependencies
  - @molecule/app-react@4.0.0

## 3.0.0

### Patch Changes

- Updated dependencies
  - @molecule/app-react@3.0.0

## 2.0.0

### Patch Changes

- @molecule/app-react@2.0.0

## 1.0.4

### Patch Changes

- Accented tiles carry their color as the shared inset accent bar, with the meta caption in the same color.

## 1.0.3

### Patch Changes

- 04d3f3b: Every labelled button renders through `cm.button()`; none is hand-styled. Visual parity with the design system, no API change.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/app-react@1.0.1
  - @molecule/app-ui@1.0.1
