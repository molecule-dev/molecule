# @molecule/api-resource-comment

## 1.8.7

### Patch Changes

- Fix cross-attempt summary model attribution and public error redaction, reserve complete document anchor namespaces, enforce atomic booking overlap and optimistic updates, normalize nested edit tool aliases, reject empty static verification outputs, and remove remaining documentation em-dashes.
- Clarify comment router HTTP status precedence, enrich UIClassMap and DisplayBox JSDoc pointers, and remove em-dashes from mock-server package documentation.

## 1.8.6

### Patch Changes

- Add first-read import, route, validation limit, and component contract documentation.

## 1.8.5

### Patch Changes

- Add dependency-isolated annotated static publishing (`./annotated`) and margin-notes Playwright assertions (`./testing`), fix mobile margin-notes scroll and light-theme dark-OS contrast, and clarify core AI, resource, routing, editor, and ClassMap contracts.
- Make `@molecule/app-theme-css-variables` lazy and CSP-safe, allow navigation-only paths in `prefer-generated-resource-clients`, capture structured Playwright check observations in `@molecule/api-ai-tools`, align `@molecule/api-static-site/annotated` provider types and document-level provenance deduplication, return structured measurements from `@molecule/app-margin-notes-html/testing`, and sync subpath and resource operation-map docs.
- Add typed summary and provenance publication helpers, render-time markdown piece attributes, and improved Sprites directory ownership handling.

## 1.8.4

### Patch Changes

- Add typed inner-target attribute builder, idempotent merge, and single-escape serializer helpers to `@molecule/app-margin-notes-html`, make an explicitly empty `summarizers: []` cache-first and network-free by default in `@molecule/api-ai-summarization-llm`, and publish concise API contracts across summarization, resource, query, routing, UI, and E2E fixture packages.

## 1.8.3

### Patch Changes

- Document concise behavioral guarantees and compact Quick Start examples in package references.

## 1.8.2

### Patch Changes

- Clarify option contracts, layout behavior, and runnable Quick Start documentation.

## 1.8.1

### Patch Changes

- Document mounted HTTP routes, query parameters, and response payload shapes in the package overview reference.

## 1.8.0

### Minor Changes

- Add dedicated `/express` subpath exports (`createArticleRouter` and `createCommentRouter`) with opt-in article feature toggles, pre-slug route hooks, strict JSON metadata validation, canonical immutable article ID resolution for comments, transactional same-resource threaded reply enforcement, mandatory custom-schema invariants, and explicit access policy registration.

## 1.7.3

### Patch Changes

- Document exact limits, defaults, return shapes, and runtime contracts in module-level JSDoc.

## 1.7.2

### Patch Changes

- Check parent-resource moderation explicitly in the scaffold router and return HTTP 403 for unauthorized comment edits and deletes.

## 1.7.1

### Patch Changes

- Add write rate limiting and resource read-access enforcement to scaffolded PUT and DELETE /comments/:commentId routes, and strip client-supplied authorName when creating authenticated comments.
- Decouple optional peer dependencies across API resources and app packages, add the database migrator bond slot, enforce SQLite pragmas on migration connections, improve CORS origin normalization, and update ConfirmButton accessible labels across armed and pending states.

## 1.7.0

### Minor Changes

- Index and search articles through the bonded `@molecule/api-search` provider when configured, and let parent-resource access policies authorize comment moderation (`action: 'moderate'`) so resource owners can delete guest or unwanted comments.

## 1.6.1

### Patch Changes

- Provide database hooks that remove comment threads when their user or article is deleted.

## 1.6.0

### Minor Changes

- Add shared Express route helpers, optional follow/reaction peers and cascade comment cleanup for articles, optional guest commenting and trimmed body validation for articles and comments, and built-in skip-link and focus-visible accessibility styles.

## 1.5.0

### Minor Changes

- Add a cast-free scaffold router with comment creation rate limiting, resourceType validation, and asc/desc listing order support.

## 1.4.1

### Patch Changes

- Return not-found when non-authors attempt to modify or delete another user's private draft article, and clamp negative pagination offsets to zero in comment list and reply handlers.
- Fail fast on missing production JWT keys, rate-limit user signup, add foreign keys and composite browse/tag/comment indexes, cap article list limits, and support optional extensible article metadata.

## 1.4.0

### Minor Changes

- Fail closed on unregistered polymorphic resource types when access policies are active, and automatically hydrate public author profiles on article and comment responses when `@molecule/api-resource-user` is loaded.

## 1.3.0

### Minor Changes

- Add parent-resource access policies with transactional comment creation checks, automatic article draft visibility enforcement, immutable article lookup by ID, and optional permalink preservation on title edits.

## 1.2.6

### Patch Changes

- Every error and label these packages show has one English text that matches its locale bond and is translated in every supported language; values are passed as {{placeholders}} instead of being written into the English.

## 1.2.5

### Patch Changes

- Include stored comment numbers on paginated comments and replies so integer-addressed APIs preserve identities across sorting, pagination and deletion. UUID-only imports remain unnumbered until explicitly numbered.

## 1.2.4

### Patch Changes

- Declare the peers this package loads on start-up as required instead of optional.

## 1.2.3

### Patch Changes

- Document that clients should address a comment thread by the parent id from the route, not by the loaded parent object.
- Describe integer comment identifiers without workload-specific examples.

## 1.2.1

### Patch Changes

- f8083ce: Clarify that default comment numbering provides integer comment identifiers.

## 1.2.0

### Minor Changes

- 648adeb: `createComment()` allocates the comment's sequential number as it creates the comment, so `commentNumbers()` and `getCommentByNumber()` see every comment this package writes; `createNumberedComment()` is the same create under its original name.

## 1.1.4

### Patch Changes

- 84337e0: - `@molecule/api-resource-article`: the README now leads with the fact that a scaffold that lists this package already has its tables.
  - `@molecule/api-resource-comment`: the README now leads with the fact that a scaffold that lists this package already has its tables.
  - `@molecule/api-resource-follow`: the README now leads with the fact that a scaffold that lists this package already has its table.
  - `@molecule/api-resource-reaction`: the README now leads with the fact that a scaffold that lists this package already has its table.

## 1.1.3

### Patch Changes

- 733afff: The package reference now names the two tables it owns — `comments` and `comment_numbers` — and the column that joins them: `comment_numbers.commentId` = `comments.id`.

## 1.1.2

### Patch Changes

- 197d316: An update always moves `updatedAt` forward, even in the same millisecond as the previous write.

## 1.1.1

### Patch Changes

- 60d0840: The README documents every export with its signature, parameters and return value, namespace members included.

## 1.1.0

### Minor Changes

- d48ed8c: Adds sequential integer numbers for comments: `createNumberedComment`, `numberComment`, `getCommentByNumber` and `commentNumbers`, with the `comment_numbers` table SQL.

## 1.0.5

### Patch Changes

- 83cdaa5: The package now publishes its table SQL, so a project installing it from npm can create its tables.

## 1.0.4

### Patch Changes

- dbd0dd1: The list endpoints clamp the `limit` query parameter into 1..500 — an oversized `limit` previously passed through unbounded to the store query (and the device query allowed up to 10000).

## 1.0.2

### Patch Changes

- e4d5855: The list endpoints now clamp the `limit` query parameter into 1..500 — an oversized `limit` previously passed through unbounded to the store query.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/api-database@1.0.1
  - @molecule/api-i18n@1.0.1
  - @molecule/api-logger@1.0.1
  - @molecule/api-resource@1.0.1
