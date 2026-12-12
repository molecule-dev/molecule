---
'@molecule/api-rate-limit-memory': patch
---

Honor each bucket's own `windowMs` and `max` in `check()`, `getRemaining()`, `refund()`, and eviction so per-call long-window limits are preserved across their full window.
