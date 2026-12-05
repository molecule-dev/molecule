---
'@molecule/api-resource-comment': patch
---

Add write rate limiting and resource read-access enforcement to scaffolded PUT and DELETE /comments/:commentId routes, and strip client-supplied authorName when creating authenticated comments.
