---
'@molecule/app-routing-vue-router': patch
'@molecule/app-vue': patch
---

Unwrap Vue reactive proxies before writing history state in `@molecule/app-routing-vue-router` and store `useRouter()` snapshots in `shallowRef` in `@molecule/app-vue` so forwarding `location.state` never triggers `DataCloneError` in `history.replaceState`.
