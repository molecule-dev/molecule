---
'@molecule/api-bonds-default-express': patch
'@molecule/api-activity-capture': patch
---

The README's setup example awaits every setup call, because a setup that loads its provider lazily bonds it only after its own `await`.
