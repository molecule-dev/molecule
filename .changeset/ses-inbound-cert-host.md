---
'@molecule/api-emails-inbound-ses': patch
---

Accept an SNS signing certificate only from Amazon SNS's own host, so a notification cannot be signed with a certificate the sender hosted on another AWS endpoint. The `AWS_SNS_SIGNING_CERT_HOSTNAME_SUFFIXES` setting is no longer read.
