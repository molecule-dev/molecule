# @molecule/api-staging-docker-compose

## 1.1.3

### Patch Changes

- Describe the Node deployment artifact generator in the package listing.

## 1.1.2

### Patch Changes

- The staging nginx config caches only content-hashed build output (`assets/`, `_app/immutable/`) for a year; every other file revalidates.

## 1.1.0

### Minor Changes

- Generate Node deployment artifacts that build native dependencies once and reuse production modules in a compatible nonroot runtime.

## 1.0.3

### Patch Changes

- e8fa75c: Docker Compose commands now run via `execFile` with an argv array (no shell) instead of an interpolated shell string, and environment slugs are validated (`[a-z0-9-]` only) before any use — closing a command-injection path for branch-name-derived slugs.

## 1.0.2

### Patch Changes

- 5048d05: Docker Compose commands are now time-bounded, so an unresponsive Docker daemon fails the call instead of leaving `up`, `down` or health checks pending indefinitely.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/api-staging@1.0.1
