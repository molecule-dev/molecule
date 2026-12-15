# @molecule/app-feature-video-timeline-react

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

- Renders VideoTimeline on web and React Native with ruler scrubbing and platform zoom controls. Requires `@molecule/app-ui-react` 4.7.0, `@molecule/app-ui` 1.9.0, and `@molecule/app-feature-track-lane-react` 4.1.0.

## 4.0.2

### Patch Changes

- Give the playhead slider a value text and the mode label visually hidden text, and hide the decorative playhead from screen readers.

## 4.0.1

### Patch Changes

- Track kind and edit-mode labels are now looked up with literal translation keys, so they follow the active locale and keep their English defaults.

## 4.0.0

### Patch Changes

- Updated dependencies
  - @molecule/app-react@4.0.0
  - @molecule/app-feature-track-lane-react@4.0.0

## 3.0.0

### Patch Changes

- Updated dependencies
  - @molecule/app-react@3.0.0
  - @molecule/app-feature-track-lane-react@3.0.0

## 2.0.0

### Patch Changes

- @molecule/app-react@2.0.0
- @molecule/app-feature-track-lane-react@2.0.0

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/app-feature-track-lane-react@1.0.1
  - @molecule/app-react@1.0.1
  - @molecule/app-ui@1.0.1
