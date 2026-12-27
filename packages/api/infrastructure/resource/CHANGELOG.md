# @molecule/api-resource

## 1.7.2

### Patch Changes

- Clarify package Quick Starts, configuration options, CSS custom properties, and browser behavior documentation.

## 1.7.1

### Patch Changes

- Add HTML sanitization and `unknown`-safe `isUuid`, field-level device validation errors, opt-in console activity payload/JSONL output, Mailgun signing/multipart/event webhook helpers, atomic entitlement reserve/release and cross-instance cache invalidation, flexible upload field matchers with memory storage and pre-storage authorization, SSE event IDs/resume/user disconnect/Express middleware/cross-instance bus support, and `@molecule/api-testing/http`.

## 1.7.0

### Minor Changes

- Accept optional per-route `{ windowMs, max, cost }` overrides in `rateLimitResourceRoute()`.

## 1.6.0

### Minor Changes

- Expose framework-neutral route registration and Fetch request and response types.

## 1.5.2

### Patch Changes

- Decouple optional peer dependencies across API resources and app packages, add the database migrator bond slot, enforce SQLite pragmas on migration connections, improve CORS origin normalization, and update ConfirmButton accessible labels across armed and pending states.

## 1.5.1

### Patch Changes

- Use Node's native `crypto.randomUUID()` instead of the third-party `uuid` package.
- Harden API resource route ownership checks, rate limits, and SQLite/PostgreSQL schema integrity.

## 1.5.0

### Minor Changes

- Add shared resource authentication and rate-limiting middleware, and use Node's native UUID generator for new resource IDs.

## 1.4.0

### Minor Changes

- Add shared Express route helpers, optional follow/reaction peers and cascade comment cleanup for articles, optional guest commenting and trimmed body validation for articles and comments, and built-in skip-link and focus-visible accessibility styles.

## 1.3.0

### Minor Changes

- Preserves server-managed IDs and timestamps when a CRUD schema parses only consumer fields, and declares the optional `clearCookie` on `MoleculeResponse`.

## 1.2.0

### Minor Changes

- Add `getUserId`, `requireUser`, `getParamId` and `idParamSchema` for the routes a resource package defines itself.

## 1.1.3

### Patch Changes

- `read` and `del` take the same resource descriptor as `create`, `update` and `query`, so `read<Props>(resource)` and `del<Props>(resource)` compile with a Zod schema and no cast.

## 1.1.2

### Patch Changes

- Every error and label these packages show has one English text that matches its locale bond and is translated in every supported language; values are passed as {{placeholders}} instead of being written into the English.

## 1.1.1

### Patch Changes

- Align generated API documentation with source declarations and signatures.

## 1.1.0

### Minor Changes

- Adapt resource request and response formats with async mappings while reusing article validation and authorization.

## 1.0.7

### Patch Changes

- Preserve authored TypeScript declarations in generated API documentation.

## 1.0.5

### Patch Changes

- adbb585: An Express 5 `Request` is now assignable to `MoleculeRequest` without a cast (`params` accepts `string | string[]`, as Express declares), so handlers can pass `req` straight to functions such as `authorization.set`.

## 1.0.4

### Patch Changes

- 5264569: The package reference now states the handler contract up front: a handler returns `{ statusCode, headers?, body }` and never writes to `res`, so `createRequestHandler` is what applies it — with the three lines to write when a handler is called directly.

## 1.0.3

### Patch Changes

- 60d0840: The README documents every export with its signature, parameters and return value, namespace members included.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/api-bond@1.0.1
  - @molecule/api-database@1.0.1
  - @molecule/api-i18n@1.0.1
  - @molecule/api-locales-resource@1.0.1
  - @molecule/api-utilities-validation@1.0.1
