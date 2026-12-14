# @molecule/api-screenshots-puppeteer

## 1.2.1

### Patch Changes

- Updated dependencies
  - @molecule/api-uptime@1.1.1

## 1.2.0

### Minor Changes

- A capture loads public addresses only. The page's own URL, every redirect it follows, and every resource its markup names is refused when the target is, or resolves to, a private, loopback or link-local address, so a URL a person supplies cannot reach inside your network. To capture pages inside your own network, create the provider with `allowPrivateNetworks: true`.

## 1.1.3

### Patch Changes

- Preserve authored TypeScript declarations in generated API documentation.

## 1.1.1

### Patch Changes

- cdcdabb: Republished through trusted publishing; no code changes.

## 1.1.0

### Minor Changes

- 4a433f7: First release: the Puppeteer `ScreenshotProvider` bond — captures PNG/JPEG images of a URL or an HTML string with in-process headless Chrome. Viewport, scale, full-page-height and pixel-budget caps are enforced before Chrome does any work; note the process has no egress guard, so only capture URLs you control.

## 1.0.0

### Minor Changes

- First release: the Puppeteer `ScreenshotProvider` bond — captures PNG/JPEG images of a URL or an HTML string with in-process headless Chrome, with the documented viewport/scale/full-page/pixel-budget caps enforced before Chrome does any work.
