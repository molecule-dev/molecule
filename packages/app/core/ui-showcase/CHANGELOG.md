# @molecule/app-ui-showcase

## 2.1.0

### Minor Changes

- Add visual showcase specifications for layout, card, form, skeleton, dropdown, and DOM kit components.

## 2.0.0

### Major Changes

- Remove the unused `svelteElement` field from `ComponentShowcase`; every framework's showcase renders its kit's components by name.

## 1.0.3

### Patch Changes

- Exports are re-exported through export-* barrels so every framework wrapper resolves.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/app-ui@1.0.1
