---
'@molecule/app-settings-panel-angular': patch
'@molecule/app-settings-panel-react': patch
'@molecule/app-settings-panel-solid': patch
'@molecule/app-settings-panel-svelte': patch
'@molecule/app-settings-panel-vue': patch
---

Submit 2FA password changes to `PATCH /api/users/:id/password` when `onChangePassword` is omitted.
