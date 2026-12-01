# @molecule/api-resource-project

## 1.0.15

### Patch Changes

- Harden API resource route ownership checks, rate limits, and SQLite/PostgreSQL schema integrity.

## 1.0.14

### Patch Changes

- Requires a string caller ID when creating a project through a legacy request adapter.

## 1.0.13

### Patch Changes

- Every error message the conversation, project and user resources return is now translated in all supported languages, with one English default per key.

## 1.0.12

### Patch Changes

- Rejections that were discarded silently are now logged, or kept as commented no-ops where ignoring them is correct.

## 1.0.11

### Patch Changes

- Declare the peers this package loads on start-up as required instead of optional.

## 1.0.10

### Patch Changes

- Record per-create sandbox and project production regions without inheriting the API Machine's Fly region.

## 1.0.9

### Patch Changes

- Validate supported project types before creating a project.

## 1.0.7

### Patch Changes

- 5ece940: The docs say that a table the app already creates keeps its own columns, so missing ones need an ALTER.

## 1.0.6

### Patch Changes

- f6510fe: Slugs fold accents, and a name that is taken gets the next free numbered slug.

## 1.0.5

### Patch Changes

- 83cdaa5: The package now publishes its table SQL, so a project installing it from npm can create its tables.

## 1.0.4

### Patch Changes

- 339f82a: `PATCH /projects/:id` now persists the starting-point fields its input type advertises (`projectType`, `framework`, `packages`, `templateSlug`, `brandingSpec`). The handler silently dropped them, so a caller persisting a chosen flagship through the route scaffolded the blank starter instead — every template demo preview deployed the generic "project-app" under the template's URL.

## 1.0.3

### Patch Changes

- 04d3f3b: The `project.created` event now carries the template and the selected packages.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/api-bond@1.0.1
  - @molecule/api-database@1.0.1
  - @molecule/api-i18n@1.0.1
  - @molecule/api-locales-project@1.0.1
  - @molecule/api-logger@1.0.1
  - @molecule/api-resource@1.0.1
