---
'@molecule/app-utilities': patch
---

Guard invalid dates in `timeAgo` so it returns an empty string instead of `NaN` output, and support an options object with custom `now` and `invalidFallback`.
