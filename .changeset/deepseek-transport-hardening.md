---
'@molecule/api-ai-deepseek': patch
---

Connection failures and timeouts now surface as the normal error event instead of an unhandled exception, and one corrupt stream line no longer cuts off an otherwise good reply. Attachment types the model cannot receive (documents, audio, video) are named in the message instead of being dropped, and caller-supplied extra body parameters are now sent.
