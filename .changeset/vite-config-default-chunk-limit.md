---
'@molecule/app-vite-config-default': patch
---

Raise default Vite `build.chunkSizeWarningLimit` to 1000 kB so standard full-stack app shells build without spurious 500 kB chunk warnings.
