# @molecule/app-ui-react-native

## 2.4.2

### Patch Changes

- Type UI adapter component props, align prop exports across frameworks, and preserve accessible field and tab associations.

## 2.4.1

### Patch Changes

- Input, Textarea, and Select change handlers expose the field's string value through `event.target.value`.

## 2.4.0

### Minor Changes

- Support canvas drag passthrough, layout observation and positioned SVG drawing on React Native.

### Patch Changes

- Accepts the next major version of the framework binding.
- Match React DOM layout and dimensions in FormField and SkeletonText.
- Updated dependencies
- Updated dependencies
  - @molecule/app-react-ui-kit-components@1.1.0

## 2.3.0

### Minor Changes

- Match the React kit’s browser components and submit named fields through FormArea on React Native Web.

### Patch Changes

- Updated dependencies
  - @molecule/app-react-ui-kit-components@1.0.1

## 2.2.0

### Minor Changes

- Support two-finger pinch and rebased drags on zoom surfaces, and carry hardware modifiers when React Native supplies pointer events.
- Pass element language to React Native accessibility and React Native Web.

### Patch Changes

- Restore default alert colors and use CSS skeleton animations on React Native Web.
- Fix focus and focus restoration in overlays and select fields on React Native Web.
- Import `FormArea` and `TextField` from the kit and submit with `Button type="submit"`, including in HTML forms on React Native Web.
- Fix RangeField imports when Vite loads the slider's CommonJS exports.
- Render a single spinner ring on React Native Web using ClassMap styles.

## 2.1.0

### Minor Changes

- Add native elements, overlay primitives, and file selection with validation.

### Patch Changes

- FileField keeps an explicit `tabIndex`, as the browser field does.

## 2.0.1

### Patch Changes

- Publish without an `./elements` entry point, since the package does not ship native elements yet.

## 2.0.0

### Major Changes

- Use `onValueChange` and `onCheckedChange` for native fields and eventless handlers for presses and focus. Requires `@molecule/app-ui` 1.13.0 or later.

## 1.0.10

### Patch Changes

- `Skeleton` and `Toast` create their `Animated.Value` once per mount in a lazy state initializer instead of on every render.

## 1.0.9

### Patch Changes

- Require the `@molecule/app-ui` version that has the ClassMap members these components use.

## 1.0.8

### Patch Changes

- Components read translations through `useTranslation()`, so their text changes language the moment the locale switches instead of on their next unrelated re-render.

## 1.0.7

### Patch Changes

- The clearable Input's clear button shows the close icon and is labelled "Clear" for screen readers, and Pagination and Table use the same English defaults as the other UI frameworks.

## 1.0.6

### Patch Changes

- ClassMap tokens for truncated text, minimum width, `object-cover`, pointer events, a left-docked drawer and the user menu parts, with numeric sizes safelisted; the React and React Native components use them instead of raw class names.

## 1.0.5

### Patch Changes

- Align generated API documentation with source declarations and signatures.

## 1.0.4

### Patch Changes

- Declare the peers this package loads on start-up as required instead of optional.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/app-i18n@1.0.1
  - @molecule/app-icons@1.0.1
  - @molecule/app-ui@1.0.1
