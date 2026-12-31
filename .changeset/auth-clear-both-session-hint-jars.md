---
'@molecule/app-auth': patch
---

Clear both unpartitioned and partitioned `mol_auth` session hint cookies independently on sign-out and guard denied `document.cookie` access.
