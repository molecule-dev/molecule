---
'@molecule/api-ai-deepseek': patch
'@molecule/api-ai-openai': patch
---

Include provider response metadata (`model`, `responseId`, `traceId`) on non-streaming `done` events.
