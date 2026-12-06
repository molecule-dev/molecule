---
'@molecule/api-payments-capture': patch
---

In production a webhook signed with the development secret is refused with an error that names `PAYMENTS_CAPTURE_WEBHOOK_SECRET`. That secret is public, so anyone could sign with it: set a secret of your own wherever this provider serves real requests.
