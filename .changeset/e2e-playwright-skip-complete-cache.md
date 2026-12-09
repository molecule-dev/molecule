---
'@molecule/app-e2e-playwright': patch
---

Skip spawning `playwright install` when the requested managed browsers already have `INSTALLATION_COMPLETE` in the browser cache.
