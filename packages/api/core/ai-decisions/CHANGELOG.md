# @molecule/api-ai-decisions

## 1.1.3

### Patch Changes

- `hasProvider()` answers `true` for a provider bonded by name when it is the only one, the provider `getProvider()` returns. It answered `false` for it, so code that runs only when `hasProvider()` is `true` never ran.

## 1.1.1

### Patch Changes

- 3333b63: Docs: lists @molecule/api-ai-decisions-kev in the provider table.

## 1.1.0

### Minor Changes

- Adds an optional `images` field to `decide()` input for bonds whose model reads images; bonds that cannot see images throw when it is set.
