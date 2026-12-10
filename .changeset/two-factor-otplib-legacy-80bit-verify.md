---
'@molecule/api-two-factor-otplib': patch
---

Allow verifying legacy 80-bit (16-char base32) TOTP secrets while keeping newly generated secrets at 160 bits and reporting genuinely truncated secrets accurately.
