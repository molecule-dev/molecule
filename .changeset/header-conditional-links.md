---
'@molecule/app-header-react': patch
'@molecule/app-header-vue': patch
'@molecule/app-header-svelte': patch
'@molecule/app-header-solid': patch
'@molecule/app-header-angular': patch
---

Allow `undefined` entries in `AppHeaderNavigation.links` so conditional literal-key object spreads compile without type errors.
