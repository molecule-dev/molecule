---
'@molecule/api-resource-article': minor
'@molecule/api-resource-comment': minor
---

Add dedicated `/express` subpath exports (`createArticleRouter` and `createCommentRouter`) with opt-in article feature toggles, pre-slug route hooks, strict JSON metadata validation, canonical immutable article ID resolution for comments, transactional same-resource threaded reply enforcement, mandatory custom-schema invariants, and explicit access policy registration.
