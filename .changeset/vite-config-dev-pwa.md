---
'@molecule/app-vite-config-default': patch
---

Serve a self-unregistering service worker and web app manifest during `vite` dev so stale preview workers do not hijack development and PWA install prompts work in dev.
