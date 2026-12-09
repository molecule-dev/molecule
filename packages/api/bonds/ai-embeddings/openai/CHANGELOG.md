# @molecule/api-ai-embeddings-openai

## 1.0.7

### Patch Changes

- Fix request validation, error handling, provider compatibility, and peer dependency ranges across API packages.

## 1.0.5

### Patch Changes

- Documents serving self-hosted models such as EmbeddingGemma 2 on vLLM through `baseUrl` and `defaultModel`.

## 1.0.4

### Patch Changes

- Documentation: the README example and wiring note now match the core (the core registers the `ai-embeddings` bond).

## 1.0.3

### Patch Changes

- fee1c2d: Correct the wiring note: `setProvider()` registers the `ai-embeddings` bond, and a second provider can be bonded by name.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/api-ai-embeddings@1.0.1
  - @molecule/api-secrets@1.0.1
