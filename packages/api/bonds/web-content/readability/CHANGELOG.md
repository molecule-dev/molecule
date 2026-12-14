# @molecule/api-web-content-readability

## 1.2.1

### Patch Changes

- Updated dependencies
  - @molecule/api-uptime@1.1.1

## 1.2.0

### Minor Changes

- A `url:` read now reaches public addresses only. The URL and every redirect it follows is refused when the target is, or resolves to, a private, loopback or link-local address, so a URL a person supplies cannot read inside your network. To read pages inside your own network, create the provider with `allowPrivateNetworks: true`.

## 1.1.3

### Patch Changes

- Parse pages with jsdom 31.

## 1.1.2

### Patch Changes

- Rejections that were discarded silently are now logged, or kept as commented no-ops where ignoring them is correct.

## 1.1.0

### Minor Changes

- beff5dc: First release of the self-hosted web content bond: Mozilla Readability + Turndown (GFM) in your own process — a bounded fetch (3 MB body cap, 30 s timeout, no JavaScript execution) plus in-process extraction from HTML, with the service limits mirrored locally. The bond has no egress guard: point `fetch` only at URLs you control.
