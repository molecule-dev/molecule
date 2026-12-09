# @molecule/app-e2e

## 1.3.3

### Patch Changes

- Default to a single Playwright worker on single-CPU environments to prevent memory and CPU contention.

## 1.3.2

### Patch Changes

- Decouple optional peer dependencies across API resources and app packages, add the database migrator bond slot, enforce SQLite pragmas on migration connections, improve CORS origin normalization, and update ConfirmButton accessible labels across armed and pending states.

## 1.3.1

### Patch Changes

- Run end-to-end tests without retries outside CI, so a failing test reports once and a flaky one is not passed silently.

## 1.3.0

### Minor Changes

- `e2eRunnerDefaults()` adds Playwright `webServer` entries from the new `e2eDevServers()`: the app's dev server and the API beside it start when nothing answers yet, and a running one is reused.

## 1.2.5

### Patch Changes

- Preserve authored TypeScript declarations in generated API documentation.

## 1.2.4

### Patch Changes

- Clarify public API usage and configuration.

## 1.2.2

### Patch Changes

- 60d0840: The README documents every export with its signature, parameters and return value, namespace members included.

## 1.2.1

### Patch Changes

- 2cfb7f4: Inside a molecule sandbox with a browser, end-to-end runs use two workers instead of half the cores (one on a 2-vCPU sandbox).

## 1.2.0

### Minor Changes

- bff88a8: Adds `e2eRunnerDefaults()`, the Playwright runner settings (workers, parallelism, retries, failure cap, per-test timeout) for the current environment, to spread into `playwright.config.ts`.

## 1.1.0

### Minor Changes

- 76defaf: Inside a molecule sandbox `resolveE2EProviderName()` now picks `playwright` when a Playwright browser is installed there and `preview` only when none is; adds `isMoleculeSandbox()`, `hasInstalledBrowser()` and `playwrightBrowsersPath()`.
