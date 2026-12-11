---
'@molecule/api-feed-rss-parser': patch
---

Replace raw SOH control byte in `utilities.ts` with an explicit `\x01` escape so the source file remains valid UTF-8 text.
