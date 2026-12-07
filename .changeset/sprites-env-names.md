---
'@molecule/api-code-sandbox-flyio-sprites': patch
---

An environment variable name that is not a shell identifier is refused before any sprite is created. It used to be written into the file every launcher runs, where a name with a line break or a backtick ran as a command.
