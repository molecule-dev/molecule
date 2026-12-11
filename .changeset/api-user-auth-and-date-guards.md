---
'@molecule/api-resource-user': patch
'@molecule/api-payments-paypal': patch
'@molecule/api-payments-stripe': patch
'@molecule/api-payments-capture': patch
'@molecule/api-payments-revenuecat': patch
'@molecule/api-payments-apple': patch
'@molecule/api-esign-hellosign': patch
'@molecule/api-wearable-fitbit': patch
'@molecule/api-crypto-prices-coinmarketcap': patch
---

Guard non-string credentials and bcrypt password-length errors in user auth handlers without orphaning rows, and guard out-of-range timestamps before calling `toISOString()` across payment, e-signature, wearable, and crypto price bonds.
