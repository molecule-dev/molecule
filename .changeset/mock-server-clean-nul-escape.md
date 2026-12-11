---
'@molecule/api-mock-server': patch
---

Replace raw NUL byte in `app-fixtures.ts` template literal with an explicit `\0` escape so the source file remains valid UTF-8 text.
