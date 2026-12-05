---
'@molecule/app-settings-panel-react': major
'@molecule/app-settings-panel-vue': major
'@molecule/app-settings-panel-svelte': major
'@molecule/app-settings-panel-solid': major
'@molecule/app-settings-panel-angular': major
---

Move `NotificationsSection` and push-toggle helpers to the `./notifications` subpath export and mark `@molecule/app-push` as an optional peer dependency so apps using the settings panel without web push do not require `@molecule/app-push`.
