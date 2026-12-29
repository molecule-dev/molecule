---
'@molecule/app-e2e-playwright': patch
---

Resolve Playwright browser launchers lazily from playwright-core instead of importing @playwright/test at runtime, preventing dual-load runner errors in monorepo setups.
