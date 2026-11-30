---
'@molecule/api-resource-article': patch
'@molecule/api-resource-comment': patch
---

Return not-found when non-authors attempt to modify or delete another user's private draft article, and clamp negative pagination offsets to zero in comment list and reply handlers.
