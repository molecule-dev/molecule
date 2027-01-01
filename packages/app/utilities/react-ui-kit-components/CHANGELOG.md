# @molecule/app-react-ui-kit-components

## 1.3.6

### Patch Changes

- Add first-read import, route, validation limit, and component contract documentation.

## 1.3.5

### Patch Changes

- Pass clicked submitter data and metadata to Form and FormArea handlers, fix Pagination navigation on empty pages past totalPages, forward FormField ARIA attributes in TagInput across all frameworks, add containerClassName to AppShellLayout across all frameworks, and expand UI styling and composition docs.

## 1.3.4

### Patch Changes

- Separate switch touch target sizing (`switchBase`) from the painted pill track (`switchTrack`) across all UI frameworks so switches maintain a 44x44px hit area with a crisp compact pill.

## 1.3.3

### Patch Changes

- Automatically flip tooltips away from overlapping visible form inputs (`input`, `textarea`, `select`, `contenteditable`) whenever a clear side fits in the viewport.
- Updated dependencies
  - @molecule/app-overlay-dom@1.1.1

## 1.3.2

### Patch Changes

- Align margin notes to inner content headings past decorative marks and wrappers, clear empty-section phone panels and support block tap-to-pin in React, add optional barLabel in margin-notes-html, and avoid dynamic import.meta.env access in app-ui-tailwind SSR.

## 1.3.1

### Patch Changes

- Add controlled open state and icon-sized trigger to `UserMenu`, prevent initial position flicker in `Dropdown` and `Tooltip`, fix centered `Select` padding, and support `onClick` on `RichText`.

## 1.3.0

### Minor Changes

- Normalize `Input`, `Select`, `Textarea`, and native date/time control alignment, font sizes, line heights, and heights; default labeled fields to clickable top-left inside labels with `labelPosition="outside"` opt-in.

## 1.2.0

### Minor Changes

- Support composable `children` and `className` across all non-void UI kit components

## 1.1.1

### Patch Changes

- Guard keyboard handlers against modified shortcuts and interactive descendants, clean up event listeners and timers across app packages, and preserve Angular icon DOM and sanitized SVG rendering.

## 1.1.0

### Minor Changes

- Support browser canvas drag passthrough, pointer callbacks, SVG hit targets, and layout observation.

### Patch Changes

- Accepts the next major version of the framework binding.
- Updated dependencies
  - @molecule/app-pointer-events-dom@1.3.0

## 1.0.1

### Patch Changes

- Provide shared React UI kit components for DOM and device renderers.
