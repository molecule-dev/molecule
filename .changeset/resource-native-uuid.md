---
'@molecule/api-resource': patch
'@molecule/api-resource-device': patch
'@molecule/api-resource-user': patch
'@molecule/api-uploads-s3': patch
---

Use Node's native `crypto.randomUUID()` instead of the third-party `uuid` package.
