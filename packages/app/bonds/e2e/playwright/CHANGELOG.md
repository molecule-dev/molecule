# @molecule/app-e2e-playwright

## 1.2.2

### Patch Changes

- Resolve Playwright browser launchers lazily from playwright-core instead of importing @playwright/test at runtime, preventing dual-load runner errors in monorepo setups.

## 1.2.1

### Patch Changes

- Format missing Linux shared library errors as a bounded 3-line remediation message and support invocation-scoped browser readiness sharing via `MOL_E2E_BROWSER_READY`.

## 1.2.0

### Minor Changes

- Add first-target desktop alignment across HTML and framework margin notes packages plus clean disposal lifecycle in margin-notes-html, project-scoped browser readiness checks and structured launch diagnostics to Playwright E2E and fixtures, and hardened header model extraction plus verified transcript format examples across agent transcript readers.

## 1.1.2

### Patch Changes

- Skip spawning `playwright install` when the requested managed browsers already have `INSTALLATION_COMPLETE` in the browser cache.

## 1.1.1

### Patch Changes

- Checks a read-only browser cache for the requested browser instead of running an installer that cannot lock it.

## 1.1.0

### Minor Changes

- Use the suite's Playwright CLI to prepare the managed browser once per test run.

## 1.0.4

### Patch Changes

- Rejections that were discarded silently are now logged, or kept as commented no-ops where ignoring them is correct.

## 1.0.2

### Patch Changes

- 76defaf: Documents the bond as the one a molecule sandbox uses (the sandbox image ships Chromium under `PLAYWRIGHT_BROWSERS_PATH`); the missing-browser error now says so instead of pointing at the preview bond.
