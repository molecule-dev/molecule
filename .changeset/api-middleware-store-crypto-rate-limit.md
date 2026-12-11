---
'@molecule/api-middleware-body-parser-express': patch
'@molecule/api-server-default-express': patch
'@molecule/api-database-postgresql': patch
'@molecule/api-database-pglite': patch
'@molecule/api-two-factor-otplib': patch
'@molecule/api-password-bcrypt': patch
'@molecule/api-encryption-aes': patch
'@molecule/api-rate-limit': patch
'@molecule/api-code-sandbox-flyio-sprites': patch
---

Return clean client errors for malformed JSON bodies and invalid UUID lookups, pass per-route rate-limit options without mutating global config, guard non-string crypto inputs, and warn once on unsupported Sprites file watching.
