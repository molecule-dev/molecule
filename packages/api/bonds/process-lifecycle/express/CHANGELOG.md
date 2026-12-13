# @molecule/api-process-lifecycle-express

## 1.4.0

### Minor Changes

- Harden authentication sessions, payment verification ownership, Web Push SSRF checks, health probe detail redaction, rate-limit scope isolation, SQLite permissions, PostgreSQL SSL URL detection, and push service-worker redirect sanitization.

## 1.3.5

### Patch Changes

- Decouple optional peer dependencies across API resources and app packages, add the database migrator bond slot, enforce SQLite pragmas on migration connections, improve CORS origin normalization, and update ConfirmButton accessible labels across armed and pending states.

## 1.3.4

### Patch Changes

- Require `@molecule/api-process-lifecycle` 1.2.1 or later, the first release that exports the drain and warmup report types this bond imports.

## 1.3.3

### Patch Changes

- Declare the peers this package loads on start-up as required instead of optional.

## 1.3.2

### Patch Changes

- Preserve authored TypeScript declarations in generated API documentation.

## 1.3.0

### Minor Changes

- Support deployment handoff headers on refused draining-readiness responses.

## 1.2.0

### Minor Changes

- 61092fb: Hold readiness closed until the boot warm-up settles and two consecutive probes pass, derive the shutdown flip window from `LB_HEALTHCHECK_INTERVAL_MS`/`LB_HEALTHCHECK_TIMEOUT_MS` (warning once when it is too short), and reap idle keep-alive sockets after a window that runs even when a drain hook fails.

## 1.1.0

### Minor Changes

- 74a0394: First release of the Express/Node process-lifecycle provider: `GET /health/live` and `GET /health/ready`, `Connection: close` on responses while draining, and SIGTERM/SIGINT graceful shutdown that drains in-flight requests and exits 0.

## 1.0.0

### Minor Changes

- First release of the Express/Node process-lifecycle provider: `GET /health/live` and `GET /health/ready`, `Connection: close` on responses while draining, and SIGTERM/SIGINT graceful shutdown that drains in-flight requests and exits 0.
