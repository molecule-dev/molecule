---
'@molecule/app-vite-config-default': patch
---

Raise default app Vitest testTimeout to 15s to prevent 5s flakes during concurrent checks on 2-vCPU environments.
