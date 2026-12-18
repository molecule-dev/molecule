---
'@molecule/app-pwa-default': patch
---

Eagerly initialize the install-prompt listener inside `registerPWA()` so early browser `beforeinstallprompt` events are captured automatically in both development and production.
