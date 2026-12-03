---
'@molecule/app-vite-config-default': patch
---

Preserve the browser `Host` header (`changeOrigin: false`) on local `/api` and `/health` Vite proxy targets so cookie-authenticated writes match `Origin` vs `Host` after page reloads in development.
