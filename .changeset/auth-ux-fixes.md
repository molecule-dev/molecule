---
'@molecule/app-ui': minor
'@molecule/app-ui-tailwind': patch
'@molecule/app-ui-react': patch
'@molecule/app-ui-vue': patch
'@molecule/app-ui-solid': patch
'@molecule/app-ui-svelte': patch
'@molecule/app-ui-angular': patch
'@molecule/app-auth-modal-react': patch
'@molecule/app-auth-modal-vue': patch
'@molecule/app-auth-modal-solid': patch
'@molecule/app-auth-modal-svelte': patch
'@molecule/app-auth-modal-angular': patch
'@molecule/app-auth-brand-header-react': minor
'@molecule/app-auth-brand-header-vue': minor
'@molecule/app-auth-brand-header-solid': minor
'@molecule/app-auth-brand-header-svelte': minor
'@molecule/app-auth-brand-header-angular': minor
'@molecule/app-settings-panel-react': patch
'@molecule/app-settings-panel-vue': patch
'@molecule/app-settings-panel-solid': patch
'@molecule/app-settings-panel-svelte': patch
'@molecule/app-settings-panel-angular': patch
---

Hide signed-out user-menu and settings controls, skip auth-modal interception when signed in or on auth routes, handle two-factor login challenges in-modal, add `as`/`wordmarkAs` heading controls and blank-tagline omission to `AuthBrandHeader`, add `inputMode` to `InputElementProps`, and avoid narrow-viewport overflow in `authFormWrapper`.
