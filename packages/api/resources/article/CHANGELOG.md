# @molecule/api-resource-article

## 1.12.8

### Patch Changes

- Use geometric phone active-section selection in margin-notes-html, emit named ForwardRefExoticComponent prop types in app-ui-react, permit empty object destructuring in Playwright fixtures in eslint-config, and tighten package documentation contracts.
- Keep persistent summary caches active across online and keyless builds with a filesystem roundtrip helper, preserve short-section phone reading-line ownership in margin-notes-html, forward root attributes on EmptyState across all five framework UI kits, allow proven client pathname predicates in prefer-generated-client, and tighten companion and resource documentation contracts.

## 1.12.7

### Patch Changes

- Add first-read import, route, validation limit, and component contract documentation.

## 1.12.6

### Patch Changes

- Add dependency-isolated annotated static publishing (`./annotated`) and margin-notes Playwright assertions (`./testing`), fix mobile margin-notes scroll and light-theme dark-OS contrast, and clarify core AI, resource, routing, editor, and ClassMap contracts.
- Make `@molecule/app-theme-css-variables` lazy and CSP-safe, allow navigation-only paths in `prefer-generated-resource-clients`, capture structured Playwright check observations in `@molecule/api-ai-tools`, align `@molecule/api-static-site/annotated` provider types and document-level provenance deduplication, return structured measurements from `@molecule/app-margin-notes-html/testing`, and sync subpath and resource operation-map docs.
- Harden publication and transcript boundaries, add static dev-server root subpath redirects, and surface compact behavioral contracts in package docs.

## 1.12.5

### Patch Changes

- Document exact tag trimming, deduplication, and case preservation behavior on article inputs and endpoints.

## 1.12.4

### Patch Changes

- Add typed inner-target attribute builder, idempotent merge, and single-escape serializer helpers to `@molecule/app-margin-notes-html`, make an explicitly empty `summarizers: []` cache-first and network-free by default in `@molecule/api-ai-summarization-llm`, and publish concise API contracts across summarization, resource, query, routing, UI, and E2E fixture packages.

## 1.12.3

### Patch Changes

- Document concise behavioral guarantees and compact Quick Start examples in package references.

## 1.12.2

### Patch Changes

- Clarify option contracts, layout behavior, and runnable Quick Start documentation.

## 1.12.1

### Patch Changes

- Document mounted HTTP routes, query parameters, and response payload shapes in the package overview reference.

## 1.12.0

### Minor Changes

- Add dedicated `/express` subpath exports (`createArticleRouter` and `createCommentRouter`) with opt-in article feature toggles, pre-slug route hooks, strict JSON metadata validation, canonical immutable article ID resolution for comments, transactional same-resource threaded reply enforcement, mandatory custom-schema invariants, and explicit access policy registration.

## 1.11.1

### Patch Changes

- Measure `articleMetadataSchema` byte limits in serialized UTF-8 bytes rather than UTF-16 code units.

## 1.11.0

### Minor Changes

- Export `ARTICLE_LIMITS` validation constants and the `ArticleListQuery` HTTP query DTO, and document built-in article tagging.

## 1.10.4

### Patch Changes

- Stabilize phone margin-notes reading anchor against panel height changes, tighten Codex Markdown role/model attribution with Go parity, expand browser globals for public scripts, and update article and summarization Quick Starts.

## 1.10.3

### Patch Changes

- Replace the comment-only Quick Start with a concise runnable createArticle/listArticles example that compiles standalone and survives search formatting.

## 1.10.2

### Patch Changes

- Align articles.sql default status column to published to match articles_status.sql and createArticle.

## 1.10.1

### Patch Changes

- Fix request validation, error handling, provider compatibility, and peer dependency ranges across API packages.

## 1.10.0

### Minor Changes

- Preserve published article slugs on title edits by default in the scaffold router (`preserveSlug: 'published'`) and omit unconstrained client metadata from public article routes unless allowlisted.

## 1.9.2

### Patch Changes

- Mark the optional `favoritedBy` query filter in the scaffold router for the `reactions` feature.

## 1.9.1

### Patch Changes

- Memoize SQLite search `createIndex()` per active database pool (invalidating on `deleteIndex()` and pool swaps), rate-limit article write routes in `scaffold-router.ts`, and clarify session-revocation purpose in `devices.sql`.

## 1.9.0

### Minor Changes

- Index and search articles through the bonded `@molecule/api-search` provider when configured, and let parent-resource access policies authorize comment moderation (`action: 'moderate'`) so resource owners can delete guest or unwanted comments.

## 1.8.3

### Patch Changes

- Remove redundant keys and indexes from resource setup SQL and index articles by author and descending update time.

## 1.8.2

### Patch Changes

- Reject unauthenticated and cross-author `status=draft`/`status=all` list requests explicitly in the editable article router.

## 1.8.1

### Patch Changes

- Remove the hardcoded `feed` slug skip from the editable article router so standalone mounts do not block the `feed` slug.

## 1.8.0

### Minor Changes

- Add shared Express route helpers, optional follow/reaction peers and cascade comment cleanup for articles, optional guest commenting and trimmed body validation for articles and comments, and built-in skip-link and focus-visible accessibility styles.

## 1.7.0

### Minor Changes

- Fail fast on missing production JWT keys, rate-limit user signup, add foreign keys and composite browse/tag/comment indexes, cap article list limits, and support optional extensible article metadata.

### Patch Changes

- Return not-found when non-authors attempt to modify or delete another user's private draft article, and clamp negative pagination offsets to zero in comment list and reply handlers.

## 1.6.0

### Minor Changes

- Fail closed on unregistered polymorphic resource types when access policies are active, and automatically hydrate public author profiles on article and comment responses when `@molecule/api-resource-user` is loaded.

## 1.5.1

### Patch Changes

- Enforce shared parent-resource access policies transactionally in `@molecule/api-resource-reaction` (`create`/`del`/`list`) and register article draft visibility explicitly in `@molecule/api-resource-article`'s scaffolded router.

## 1.5.0

### Minor Changes

- Add parent-resource access policies with transactional comment creation checks, automatic article draft visibility enforcement, immutable article lookup by ID, and optional permalink preservation on title edits.

## 1.4.0

### Minor Changes

- Add draft/publish workflow (`status`, `publishedAt`) and case-insensitive search (`q`) across title, description, body, and tags to `@molecule/api-resource-article`.

## 1.3.3

### Patch Changes

- Ship the editable Express router source (Express is now a peer dependency) and validate article mutations made directly through the service.

## 1.3.2

### Patch Changes

- Apply the `authorId` that a list request adapter supplies before counting and paging articles. Keep support for the legacy `author` query key.

## 1.3.1

### Patch Changes

- Show how to reuse article filters and project a paginated preview response in a custom route.

## 1.3.0

### Minor Changes

- Expose uniqueArticleSlug for custom workflows using the article resource's slug policy.

## 1.2.7

### Patch Changes

- Documents that `tagList` and `article_tags` hold the same tags and that the service writes both.

## 1.2.6

### Patch Changes

- Accept null session identities on public article reads so shared auth helpers compose without an anonymous-viewer conversion.

## 1.2.5

### Patch Changes

- Every error and label these packages show has one English text that matches its locale bond and is translated in every supported language; values are passed as {{placeholders}} instead of being written into the English.

## 1.2.4

### Patch Changes

- Count every page of tags so complete catalogs and popularity counts remain correct beyond the database read cap.

## 1.2.3

### Patch Changes

- Add batched public profile and follow-state reads for collection responses.

## 1.2.2

### Patch Changes

- Clarify raw and hydrated article lookups for custom API routes.

## 1.2.1

### Patch Changes

- Show configurable HTTP handlers and wire format mappings in the article documentation introduction.

## 1.2.0

### Minor Changes

- Adapt resource request and response formats with async mappings while reusing article validation and authorization.

## 1.1.6

### Patch Changes

- Declare the peers this package loads on start-up as required instead of optional.

## 1.1.5

### Patch Changes

- Document that `createArticle` stamps `createdAt`/`updatedAt` strictly increasing per process and `updateArticle` always moves `updatedAt` past the stored value — an app never writes those columns itself.

## 1.1.3

### Patch Changes

- a9b4bc1: Document the user identity the followed-authors feed and `follow` share: for `targetType` `'user'`, `follows.targetId` is the target's user id (the value `articles.authorId` holds), so a username or display handle must be resolved first.

## 1.1.2

### Patch Changes

- 84337e0: - `@molecule/api-resource-article`: the README now leads with the fact that a scaffold that lists this package already has its tables.
  - `@molecule/api-resource-comment`: the README now leads with the fact that a scaffold that lists this package already has its tables.
  - `@molecule/api-resource-follow`: the README now leads with the fact that a scaffold that lists this package already has its table.
  - `@molecule/api-resource-reaction`: the README now leads with the fact that a scaffold that lists this package already has its table.

## 1.1.1

### Patch Changes

- 6e60d60: - `@molecule/api-resource-api-key`: the setup SQL now ships at `src/__setup__/api_keys.sql`, the path its README states.
  - `@molecule/api-resource-article`: the README names `src/__setup__/` as the directory its four setup SQL files ship in.
  - `@molecule/api-resource-device`: the setup SQL now ships at `src/__setup__/devices.sql`, the path its README states.
  - `@molecule/api-resource-firmware`: the README names `src/__setup__/firmware.sql` as the setup SQL path.
  - `@molecule/api-resource-journal-entry`: the README names `src/__setup__/journal_entries.sql` as the setup SQL path.
  - `@molecule/api-resource-payment`: the setup SQL now ships at `src/__setup__/payments.sql`, the path its README states.
  - `@molecule/api-resource-status-page`: the setup SQL now ships under `src/__setup__/`, the path its README states.
  - `@molecule/api-resource-user`: the setup SQL now ships at `src/__setup__/users.sql` and `src/__setup__/usersSecrets.sql`, the paths its README states.

## 1.1.0

### Minor Changes

- 6fa3451: `allTags()` returns every tag in use, and `GET /articles/tags` with no `?limit=` answers it instead of capping at the 20 most-used tags. `popularTags(limit)` keeps its top-20 default — now stated in its own docs, with `Number.POSITIVE_INFINITY` (or `allTags()`) as the whole-list call. A `GET /tags` endpoint built on the bare `popularTags()` default silently dropped every tag past the twentieth once a database held more than 20.

## 1.0.7

### Patch Changes

- 733afff: The package reference now names the two tables it owns — `articles` and `article_tags` — and the column that joins them: `article_tags.articleId` = `articles.id`.

## 1.0.6

### Patch Changes

- 3bcb78c: The package ships the `reactions` and `follows` tables it reads, so a project that installs only `@molecule/api-resource-article` creates every table its endpoints need — favorites and the followed-authors feed answered `no such table: reactions` before.

## 1.0.5

### Patch Changes

- 197d316: An update always moves `updatedAt` forward, even in the same millisecond as the previous write.

## 1.0.4

### Patch Changes

- 60d0840: The README documents every export with its signature, parameters and return value, namespace members included.

## 1.0.3

### Patch Changes

- b70b162: `article_tags` records the order the tags were given in — a new `position` column — so a reader of the join table gets the tags in that order.

## 1.0.2

### Patch Changes

- d48ed8c: Points integer comment ids at `createNumberedComment` in `@molecule/api-resource-comment`.

## 1.0.1

### Patch Changes

- 3b922e4: A slug lookup that answers `undefined` counts as free.
