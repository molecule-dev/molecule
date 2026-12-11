---
'@molecule/api-channel-slack': patch
---

Instantiate the default `provider` export lazily via a `Proxy` so env vars loaded after module import are picked up consistently.
