---
'@molecule/api-resource-user': minor
---

Upgrade default two-factor recovery codes to 20 characters with keyed HMAC-SHA256 hashing (configurable via `recoveryCodeLength` and `recoveryCodeSecret` with backward-compatible verification), export standalone `verifyUserTwoFactor`, add `requireTwoFactorOnDelete` to `handlers.del`, and add `acquireUserLock` with active-transaction lock safety.
