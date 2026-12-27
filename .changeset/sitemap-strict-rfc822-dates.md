---
'@molecule/api-sitemap-xml': patch
---

Reject invalid dates and timezone-less datetime strings in `toRFC822` instead of emitting `"Invalid Date"` or host-local timestamps.
