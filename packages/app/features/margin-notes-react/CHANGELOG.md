# @molecule/app-margin-notes-react

## 5.3.0

### Minor Changes

- Add first-target desktop alignment across HTML and framework margin notes packages plus clean disposal lifecycle in margin-notes-html, project-scoped browser readiness checks and structured launch diagnostics to Playwright E2E and fixtures, and hardened header model extraction plus verified transcript format examples across agent transcript readers.

## 5.2.3

### Patch Changes

- Align desktop margin-note gutters with `marginTop` instead of `paddingTop` and drop redundant switch touch-target overrides.

## 5.2.2

### Patch Changes

- Forward id, aria-label, and aria-labelledby onto TagInput across all five UI frameworks and add concise runnable Quick Start examples for margin notes, agent transcripts, and text provenance packages.

## 5.2.1

### Patch Changes

- Match MarginNotes container width gap (2rem) to its flex gap, expose data-has-notes on the root element, and clarify Markdown transcript export and committed summary cache usage in package documentation.

## 5.2.0

### Minor Changes

- Align margin notes to inner content headings past decorative marks and wrappers, clear empty-section phone panels and support block tap-to-pin in React, add optional barLabel in margin-notes-html, and avoid dynamic import.meta.env access in app-ui-tailwind SSR.

## 5.1.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 5.0.1

### Patch Changes

- Accepts the next major version of the framework binding.

## 5.0.0

### Major Changes

- Use Box props for MarginNotes and follow the reading position on web and React Native.

## 4.0.2

### Patch Changes

- A margin mark without a `markLabel` is decorative and hidden from assistive technology, instead of an image with no name.

## 4.0.1

### Patch Changes

- Keyboard and screen-reader access for canvas nodes, annotation pins, map drawing, the piano roll and margin notes, with translated labels.

## 4.0.0

### Patch Changes

- Updated dependencies
  - @molecule/app-react@4.0.0
  - @molecule/app-ui-react@4.0.0

## 3.0.0

### Patch Changes

- Updated dependencies
  - @molecule/app-react@3.0.0
  - @molecule/app-ui-react@3.0.0

## 2.0.0

### Patch Changes

- @molecule/app-react@2.0.0
- @molecule/app-ui-react@2.0.0

## 1.0.6

### Patch Changes

- The README example detects heading levels with `text.match()`; behavior is unchanged. First release to carry the fixes listed under 1.0.2–1.0.5.

## 1.0.5

### Patch Changes

- A prompt that produced several paragraphs is shown once, and a prompt spanning two sections no longer carries a section's summary into the previous section.

## 1.0.4

### Patch Changes

- Republish at 1.0.4: carries the sticky-summary section-row fix and the tap-kind notes improvement that npm's registry could not accept as 1.0.2/1.0.3.

## 1.0.3

### Patch Changes

- cce2f84: A section's notes share one row for the whole section, so a sticky summary stays pinned until the section ends.

## 1.0.2

### Patch Changes

- A tapped paragraph now shows its tap-kind notes in the phone panel even while that kind's switch is off, and the README leads with a complete, tested post-body example.

## 1.0.1

### Patch Changes

- Require `@molecule/app-ui` ^1.2.0, which provides the `hiddenBelow` ClassMap member the layout uses.
