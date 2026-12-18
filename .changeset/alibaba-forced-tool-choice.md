---
'@molecule/api-ai-alibaba': patch
---

Omit `chat_template_kwargs` on forced tool-choice requests so re-hosted Qwen4 models preserve structured tool arguments.
