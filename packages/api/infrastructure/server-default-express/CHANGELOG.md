# @molecule/api-server-default-express

## 1.2.13

### Patch Changes

- Updated dependencies
  - @molecule/api-process-lifecycle-express@1.4.0

## 1.2.12

### Patch Changes

- Return clean client errors for malformed JSON bodies and invalid UUID lookups, pass per-route rate-limit options without mutating global config, guard non-string crypto inputs, and warn once on unsupported Sprites file watching.

## 1.2.11

### Patch Changes

- Updated dependencies
  - @molecule/api-process-lifecycle-express@1.3.5

## 1.2.10

### Patch Changes

- An installed `@molecule/api-realtime` that fails to load now stops startup with its error instead of the server booting without realtime.

## 1.2.9

### Patch Changes

- The server attaches a bonded realtime provider created with `deferAttach: true` to the API's HTTP server before it listens, so bond setup needs no server-created hook.

## 1.2.8

### Patch Changes

- Publishes the changes listed under the previous version, which was not released to npm.

## 1.2.7

### Patch Changes

- Note that upload routes no longer need the `preBodyParser` hook.

## 1.2.6

### Patch Changes

- Updated dependencies
  - @molecule/api-process-lifecycle-express@1.3.4

## 1.2.5

### Patch Changes

- Preserve nonzero fatal exits and capture startup errors for editor feedback.
- Updated dependencies
  - @molecule/api-process-lifecycle-express@1.3.3

## 1.2.4

### Patch Changes

- The README lists every member of long type declarations and keeps long descriptions whole.

## 1.2.3

### Patch Changes

- Updated dependencies
  - @molecule/api-process-lifecycle-express@1.3.2

## 1.2.1

### Patch Changes

- Updated dependencies
  - @molecule/api-process-lifecycle-express@1.3.0

## 1.2.0

### Minor Changes

- 61092fb: Readiness now answers 503 until the boot warm-up settles and two consecutive probes pass, so a rolling deploy does not route to a still-warming instance.

### Patch Changes

- Updated dependencies [7b65737]
- Updated dependencies [61092fb]
- Updated dependencies [61092fb]
  - @molecule/api-process-lifecycle@1.2.0
  - @molecule/api-process-lifecycle-express@1.2.0

## 1.1.0

### Minor Changes

- 74a0394: The default Express server now wires the process lifecycle automatically: `GET /health/live`, `GET /health/ready`, and SIGTERM/SIGINT graceful shutdown (drain bound `SHUTDOWN_TIMEOUT_MS`, ordered shutdown hooks, exit 0). Pass `lifecycle: { disabled: true }` to opt out.

### Patch Changes

- Updated dependencies [74a0394]
- Updated dependencies [74a0394]
  - @molecule/api-process-lifecycle@1.1.0
  - @molecule/api-process-lifecycle-express@1.1.0

## 1.0.4

### Patch Changes

- 99f6f19: The API server now keeps an idle keep-alive connection longer than a proxy's connection pool does, so a request is never reused onto a socket the server is closing.

## 1.0.3

### Patch Changes

- 240411e: HTTPS mode now loads `pem` correctly from this ES module and says how to install it when missing; `pem` is declared as an optional peer dependency.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/api-error-tracking@1.0.1
  - @molecule/api-logger@1.0.1
  - @molecule/api-middleware-body-parser@1.0.1
  - @molecule/api-middleware-cookie-parser@1.0.1
  - @molecule/api-middleware-cors@1.0.1
  - @molecule/api-secrets@1.0.1
