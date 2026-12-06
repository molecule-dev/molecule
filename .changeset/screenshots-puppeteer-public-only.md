---
'@molecule/api-screenshots-puppeteer': minor
---

A capture loads public addresses only. The page's own URL, every redirect it follows, and every resource its markup names is refused when the target is, or resolves to, a private, loopback or link-local address, so a URL a person supplies cannot reach inside your network. To capture pages inside your own network, create the provider with `allowPrivateNetworks: true`.
