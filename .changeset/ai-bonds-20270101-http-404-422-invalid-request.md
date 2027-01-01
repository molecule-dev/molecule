---
'@molecule/api-ai-alibaba': patch
'@molecule/api-ai-anthropic': patch
'@molecule/api-ai-deepseek': patch
'@molecule/api-ai-google': patch
'@molecule/api-ai-minimax': patch
'@molecule/api-ai-mistral': patch
'@molecule/api-ai-moonshot': patch
'@molecule/api-ai-openai': patch
'@molecule/api-ai-xai': patch
'@molecule/api-ai-zhipu': patch
---

Maps HTTP 404 and 422 API rejections to the non-retryable invalid request error message instead of the generic retryable service error fallback.
