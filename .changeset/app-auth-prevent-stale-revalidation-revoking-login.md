---
'@molecule/app-auth': patch
---

Prevent background session checks (`validateSession`, in-flight `initialize`, and scheduled `refresh`) from revoking an active `login()` or `register()` request.
