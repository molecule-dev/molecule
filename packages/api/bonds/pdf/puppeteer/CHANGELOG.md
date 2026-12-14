# @molecule/api-pdf-puppeteer

## 1.1.2

### Patch Changes

- Updated dependencies
  - @molecule/api-uptime@1.1.1

## 1.1.1

### Patch Changes

- Fix request validation, error handling, provider compatibility, and peer dependency ranges across API packages.

## 1.1.0

### Minor Changes

- A rendered document loads public addresses only. Every image, stylesheet, font or script the document names is refused when the target is, or resolves to, a private, loopback or link-local address, so a value a person typed cannot make the renderer read inside your network. To load assets from inside your own network, create the provider with `allowPrivateNetworks: true`.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/api-pdf@1.0.1
