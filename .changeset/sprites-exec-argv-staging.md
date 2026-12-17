---
'@molecule/api-code-sandbox-flyio-sprites': patch
---

Stage shell commands and creation env scripts exceeding Fly Sprites 2's 8 KiB per-argument limit through `/fs/write` before execution.
