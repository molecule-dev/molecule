---
'@molecule/api-ai-moonshot': patch
---

A chat request now reports a dropped connection, a timeout, a stream that dies mid-answer or a non-JSON reply as the usual error event instead of throwing, and cancelling during a rate-limit retry stops cleanly. Attachments this provider cannot receive are named to the model instead of dropped, request-body extras are sent, and a tool call is reported as soon as it starts streaming.
