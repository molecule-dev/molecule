---
'@molecule/api-utilities-validation': minor
'@molecule/api-resource': patch
'@molecule/api-resource-device': patch
'@molecule/api-activity-console': minor
'@molecule/api-emails-inbound-mailgun': minor
'@molecule/api-entitlements': minor
'@molecule/api-middleware-body-parser': minor
'@molecule/api-uploads': minor
'@molecule/api-middleware-body-parser-express': minor
'@molecule/api-middleware-body-parser-fastify': minor
'@molecule/api-middleware-body-parser-nestjs': minor
'@molecule/api-realtime': minor
'@molecule/api-realtime-sse': minor
'@molecule/api-testing': minor
---

Add HTML sanitization and `unknown`-safe `isUuid`, field-level device validation errors, opt-in console activity payload/JSONL output, Mailgun signing/multipart/event webhook helpers, atomic entitlement reserve/release and cross-instance cache invalidation, flexible upload field matchers with memory storage and pre-storage authorization, SSE event IDs/resume/user disconnect/Express middleware/cross-instance bus support, and `@molecule/api-testing/http`.
