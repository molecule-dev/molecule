---
'@molecule/api-resource-status-page': patch
'@molecule/api-resource-payment': patch
'@molecule/api-resource-task': patch
'@molecule/api-resource-wiki-page': patch
'@molecule/api-resource-event-type': patch
'@molecule/api-resource-feature-flag': patch
'@molecule/api-resource-activity-feed': patch
'@molecule/api-resource-journal-entry': patch
'@molecule/api-resource-booking': patch
'@molecule/api-trash': patch
'@molecule/api-resource-workspace': patch
'@molecule/api-resource-meeting': patch
'@molecule/api-resource-medication': patch
'@molecule/api-resource-readings': patch
'@molecule/api-resource-product': patch
'@molecule/api-resource-property': patch
'@molecule/api-resource-room-type': patch
'@molecule/api-emails-inbound-mailgun': patch
'@molecule/api-payments-stripe': patch
---

Harden API resource schema, query, date, and numeric bounds validation across 17 resource packages, wrap event-type availability rule replacement in a transaction, and register optional Mailgun and Stripe Connect webhook signing secrets.
