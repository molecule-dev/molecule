---
'@molecule/api-resource-user': patch
'@molecule/api-resource-article': minor
'@molecule/api-resource-comment': minor
'@molecule/api-resource-reaction': patch
---

Fail closed on unregistered polymorphic resource types when access policies are active, and automatically hydrate public author profiles on article and comment responses when `@molecule/api-resource-user` is loaded.
