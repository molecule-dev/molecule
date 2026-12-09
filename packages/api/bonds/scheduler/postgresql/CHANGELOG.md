# @molecule/api-scheduler-postgresql

## 1.1.5

### Patch Changes

- Fix request validation, error handling, provider compatibility, and peer dependency ranges across API packages.

## 1.1.4

### Patch Changes

- Raise the `@molecule/*` peer dependency floor to the first version that exports everything this package imports.

## 1.1.3

### Patch Changes

- Rejections that were discarded silently are now logged, or kept as commented no-ops where ignoring them is correct.

## 1.1.2

### Patch Changes

- Preserve authored TypeScript declarations in generated API documentation.

## 1.1.0

### Minor Changes

- b3ddf3a: First release of the PostgreSQL-coordinated scheduler: a per-task advisory lock held for the interval makes a scheduled task run once across every API instance.
