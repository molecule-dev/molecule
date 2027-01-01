# @molecule/api-phone-verification-sms

## 1.1.1

### Patch Changes

- Promote behavioral guarantees, error handling, and integration handoff contracts into package documentation.

## 1.1.0

### Minor Changes

- Add multi-instance database transaction and sorted PostgreSQL advisory locks, multi-window rate-limit arrays with `limitScope`/`windowSeconds` error metadata, direct `getVerifiedRecord`/`persistVerifiedRecord` hooks, and explicit `devFallback` / 503 `not_configured` handling when no SMS provider is bonded.

## 1.0.0

### Major Changes

- Initial release of the SMS-backed phone number verification provider with E.164 normalization, salted HMAC-SHA256 OTP storage, rate limits, cooldowns, re-authentication hooks, and SQL/in-memory stores.
