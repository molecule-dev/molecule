# @molecule/api-ai-rag-qa

## 1.0.5

### Patch Changes

- Promote behavioral guarantees, error handling, and integration handoff contracts into package documentation.

## 1.0.4

### Patch Changes

- Drop an unused peer dependency on the Express bond bundle.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/api-ai@1.0.1
  - @molecule/api-ai-embeddings@1.0.1
  - @molecule/api-ai-vector-store@1.0.1
  - @molecule/api-bonds-default-express@1.0.1
  - @molecule/api-database@1.0.1
  - @molecule/api-i18n@1.0.1
  - @molecule/api-middleware-validation@1.0.1
