---
'@molecule/api-kyc-stripe-identity': patch
'@molecule/api-esign-hellosign': patch
---

Throw tagged `config.notConfigured` errors when secrets are missing, preserve error tags through HelloSign error sanitization, and harden Stripe Identity signature parsing for whitespace, strict timestamps, uppercase hex, and raw Buffers.
