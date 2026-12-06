---
'@molecule/api-web-content-readability': minor
---

A `url:` read now reaches public addresses only. The URL and every redirect it follows is refused when the target is, or resolves to, a private, loopback or link-local address, so a URL a person supplies cannot read inside your network. To read pages inside your own network, create the provider with `allowPrivateNetworks: true`.
