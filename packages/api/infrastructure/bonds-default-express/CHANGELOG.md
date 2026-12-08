# @molecule/api-bonds-default-express

## 1.3.2

### Patch Changes

- Support Fetch-native resource mounting and asynchronous session signing while preserving the Express entry points. Add Hono middleware and Web Crypto bonds for native API hosts.

## 1.3.1

### Patch Changes

- An app bonded to OpenAI chat through `setupAiOpenai()` starts without `OPENAI_API_KEY`: the provider is built on its first use, so a missing key fails the first call that needs it instead of the boot. A chat provider bonded through `setupAiOpenai()` or `setupAiAnthropic()` is also the default one, so `hasProvider()` and `validateBonds()` see it.
- The README's setup example awaits every setup call, because a setup that loads its provider lazily bonds it only after its own `await`.

## 1.3.0

### Minor Changes

- Decouple optional peer dependencies across API resources and app packages, add the database migrator bond slot, enforce SQLite pragmas on migration connections, improve CORS origin normalization, and update ConfirmButton accessible labels across armed and pending states.

## 1.2.1

### Patch Changes

- Publishes the changes listed under the previous version, which was not released to npm.

## 1.2.0

### Minor Changes

- Wire the upload parser factory, so `receiveUploads()` works with the default bonds.

## 1.1.5

### Patch Changes

- Every error and label these packages show has one English text that matches its locale bond and is translated in every supported language; values are passed as {{placeholders}} instead of being written into the English.

## 1.1.4

### Patch Changes

- Align generated API documentation with source declarations and signatures.

## 1.1.3

### Patch Changes

- Preserve authored TypeScript declarations in generated API documentation.

## 1.1.1

### Patch Changes

- 60d0840: The README documents every export with its signature, parameters and return value, namespace members included.

## 1.1.0

### Minor Changes

- 0b84110: Adds `setupDatabasePglite`, `setupPaymentsCapture`, `setupEmailsCapture` and `createMigratorPglite`, the setup functions for a zero-server browser profile; `@molecule/api-database-pglite` and `@molecule/api-payments-capture` are optional peers, loaded only when called.

## 1.0.3

### Patch Changes

- 240411e: Declares `zod` as a dependency and `express` and `@molecule/api-server-default-express` as peer dependencies.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/api-ai-anthropic@1.0.1
  - @molecule/api-ai-embeddings@1.0.1
  - @molecule/api-ai-embeddings-openai@1.0.1
  - @molecule/api-ai-openai@1.0.1
  - @molecule/api-ai-speech@1.0.1
  - @molecule/api-ai-speech-openai@1.0.1
  - @molecule/api-ai-vector-store@1.0.1
  - @molecule/api-ai-vector-store-pgvector@1.0.1
  - @molecule/api-analytics@1.0.1
  - @molecule/api-audit@1.0.1
  - @molecule/api-audit-database@1.0.1
  - @molecule/api-bond@1.0.1
  - @molecule/api-cache@1.0.1
  - @molecule/api-cache-memory@1.0.1
  - @molecule/api-cache-redis@1.0.1
  - @molecule/api-config@1.0.1
  - @molecule/api-config-env@1.0.1
  - @molecule/api-cron@1.0.1
  - @molecule/api-cron-node-cron@1.0.1
  - @molecule/api-database@1.0.1
  - @molecule/api-database-postgresql@1.0.1
  - @molecule/api-emails@1.0.1
  - @molecule/api-emails-capture@1.0.1
  - @molecule/api-emails-mailgun@1.0.1
  - @molecule/api-encryption@1.0.1
  - @molecule/api-encryption-aes@1.0.1
  - @molecule/api-entitlements@1.0.1
  - @molecule/api-error-tracking@1.0.1
  - @molecule/api-error-tracking-console@1.0.1
  - @molecule/api-error-tracking-sentry@1.0.1
  - @molecule/api-geolocation@1.0.1
  - @molecule/api-geolocation-google@1.0.1
  - @molecule/api-geolocation-mapbox@1.0.1
  - @molecule/api-geolocation-nominatim@1.0.1
  - @molecule/api-http@1.0.1
  - @molecule/api-http-fetch@1.0.1
  - @molecule/api-i18n@1.0.1
  - @molecule/api-image@1.0.1
  - @molecule/api-image-sharp@1.0.1
  - @molecule/api-import-export@1.0.1
  - @molecule/api-import-export-csv@1.0.1
  - @molecule/api-jwt@1.0.1
  - @molecule/api-jwt-jsonwebtoken@1.0.1
  - @molecule/api-logger@1.0.1
  - @molecule/api-media-streaming@1.0.1
  - @molecule/api-media-streaming-hls@1.0.1
  - @molecule/api-middleware-body-parser@1.0.1
  - @molecule/api-middleware-body-parser-express@1.0.1
  - @molecule/api-middleware-cookie-parser@1.0.1
  - @molecule/api-middleware-cookie-parser-express@1.0.1
  - @molecule/api-middleware-cors@1.0.1
  - @molecule/api-middleware-cors-express@1.0.1
  - @molecule/api-middleware-validation@1.0.1
  - @molecule/api-notifications-webhook@1.0.1
  - @molecule/api-password@1.0.1
  - @molecule/api-password-bcrypt@1.0.1
  - @molecule/api-payments@1.0.1
  - @molecule/api-payments-stripe@1.0.1
  - @molecule/api-pdf@1.0.1
  - @molecule/api-pdf-pdfkit@1.0.1
  - @molecule/api-permissions@1.0.1
  - @molecule/api-permissions-custom@1.0.1
  - @molecule/api-push-capture@1.0.1
  - @molecule/api-push-notifications@1.0.1
  - @molecule/api-push-notifications-web-push@1.0.1
  - @molecule/api-queue@1.0.1
  - @molecule/api-queue-memory@1.0.1
  - @molecule/api-queue-redis@1.0.1
  - @molecule/api-rate-limit@1.0.1
  - @molecule/api-rate-limit-memory@1.0.1
  - @molecule/api-realtime@1.0.1
  - @molecule/api-realtime-socketio@1.0.1
  - @molecule/api-realtime-sse@1.0.1
  - @molecule/api-realtime-ws@1.0.1
  - @molecule/api-reporting@1.0.1
  - @molecule/api-reporting-database@1.0.1
  - @molecule/api-resource@1.0.1
  - @molecule/api-resource-device@1.0.1
  - @molecule/api-resource-payment@1.0.1
  - @molecule/api-resource-user@1.0.1
  - @molecule/api-search@1.0.1
  - @molecule/api-search-meilisearch@1.0.1
  - @molecule/api-search-postgres@1.0.1
  - @molecule/api-secrets@1.0.1
  - @molecule/api-secrets-env@1.0.1
  - @molecule/api-two-factor@1.0.1
  - @molecule/api-two-factor-otplib@1.0.1
  - @molecule/api-uploads@1.0.1
  - @molecule/api-uploads-filesystem@1.0.1
  - @molecule/api-uploads-s3@1.0.1
  - @molecule/api-webhook@1.0.1
  - @molecule/api-webhook-http@1.0.1
  - @molecule/api-workflow@1.0.1
  - @molecule/api-workflow-database@1.0.1
