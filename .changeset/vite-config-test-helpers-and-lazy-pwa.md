---
'@molecule/app-vite-config-default': patch
---

Ignore test-only helper modules in `src/` during unreached-source checks and automatically precache dynamically imported JS chunks from packages declaring `molecule.pwaPrecache`.
