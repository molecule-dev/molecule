---
'@molecule/app-react': patch
'@molecule/app-vue': patch
'@molecule/app-solid': patch
'@molecule/app-svelte': patch
'@molecule/app-angular': patch
---

Default `useAuth`, `useAuthClient`, `useUser`, and `UseAuthResult` user type parameter `T` to `UserProfile` instead of `unknown`, matching `@molecule/app-auth`.
