# @molecule/api-phone-verification

## 1.1.0

### Minor Changes

- Add multi-instance database transaction and sorted PostgreSQL advisory locks, multi-window rate-limit arrays with `limitScope`/`windowSeconds` error metadata, direct `getVerifiedRecord`/`persistVerifiedRecord` hooks, and explicit `devFallback` / 503 `not_configured` handling when no SMS provider is bonded.

## 1.0.0

### Major Changes

- Initial release of the phone number verification core interface and bond accessors.
