---
'@molecule/api-ai': patch
'@molecule/api-ai-agents': patch
'@molecule/api-ai-classification': patch
'@molecule/api-ai-decisions': patch
'@molecule/api-ai-rag': patch
'@molecule/api-ai-summarization': patch
'@molecule/api-model-hosting': patch
---

`hasProvider()` answers `true` for a provider bonded by name when it is the only one, the provider `getProvider()` returns. It answered `false` for it, so code that runs only when `hasProvider()` is `true` never ran.
