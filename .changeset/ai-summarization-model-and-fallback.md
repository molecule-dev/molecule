---
'@molecule/api-ai-summarization': minor
'@molecule/api-ai-summarization-llm': minor
---

Report provider-resolved model provenance on summarization results and cache entries, segment sentences with `Intl.Segmenter`, and add `onCapFailure: 'empty'` (defaulted under `strictCap: true`) so unusable capped completions return empty results instead of throwing.
