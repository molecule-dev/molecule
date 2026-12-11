---
'@molecule/api-payments-revenuecat': patch
'@molecule/api-payments-capture': patch
'@molecule/api-payments-paypal': patch
'@molecule/api-payments-stripe': patch
---

Use case-insensitive webhook header lookups across payment adapters, support `STRIPE_CONNECT_WEBHOOK_SECRET` on Stripe Connect webhooks, and reject blank or non-positive RevenueCat replay tolerances.
