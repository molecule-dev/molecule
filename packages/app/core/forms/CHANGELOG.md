# @molecule/app-forms

## 2.4.1

### Patch Changes

- Harden HTML sanitization budgets, IPv6/pinned-IP SSRF guards, email validation performance, public status-page field redaction, SSR DOMPurify fail-closed behavior, and default production sourcemap output.

## 2.4.0

### Minor Changes

- Keep earlier loaded fields when a form receives independent field fills. Preserve unchanged dirty-field validation state and discard the previous draft when a record id changes.

## 2.3.2

### Patch Changes

- Preserve edited nested fields while hydrating untouched form values.

## 2.3.1

### Patch Changes

- `FieldState.validating` reports a running validation, a default that `register` fills in reaches subscribers without another change, and the native controller accepts `register(name, options)`.

## 2.3.0

### Minor Changes

- Keep rejected submissions in form state and render accessible server error lists by default in React forms.

## 2.2.0

### Minor Changes

- Make late-value rebasing validation-safe, symmetric for sparse arrays, and aware of registered defaults.
- Add external form values and reset options for filling pristine fields without replacing edits.

### Patch Changes

- Own validation and submit errors by field revisions, and preserve edited profile fields and composite values through late records.

## 2.1.1

### Patch Changes

- Requires `@molecule/app-i18n` 1.1.2 or later.

## 2.1.0

### Minor Changes

- Default validation messages now go through the bonded i18n provider, so they show in the active locale.

### Patch Changes

- An empty or blank rule message, an empty, blank or non-string translation, or a custom validator's empty string no longer turns validation off.

## 2.0.0

### Major Changes

- Accept an ordinary `interface` as a form's values type: every form entrypoint now constrains it to the exported `FormValuesConstraint<T>` instead of `Record<string, unknown>`, while primitives, arrays, functions and `Date` stay rejected. Generic forwarders that name `Record<string, unknown>` or `object` must copy that constraint.

## 1.0.5

### Patch Changes

- Preserve authored TypeScript declarations in generated API documentation.

## 1.0.3

### Patch Changes

- c78c76f: Make `reset(values)` establish the resulting values as the new clean baseline, so a form reset to freshly loaded or saved data reads clean.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/app-bond@1.0.1
