---
'@molecule/api-ai-summarization-llm': patch
---

Skip redundant file writes in `createFileSummaryCache.save()` when cached summaries have not changed.
