---
'@molecule/api-emails-inbound-ses': patch
---

Treat blank `AWS_SES_INBOUND_TOPIC_ARN` and `AWS_SES_INBOUND_ACCOUNT_ID` env values as unset so webhook verification fails closed with `config.notConfigured`.
