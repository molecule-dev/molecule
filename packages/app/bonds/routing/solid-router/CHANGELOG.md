# @molecule/app-routing-solid-router

## 1.5.0

### Minor Changes

- Add model-agnostic offline cache lookup to `@molecule/api-ai-summarization-llm`, single-parse `parseMarkdownBlocks` to `@molecule/app-markdown-marked`, `lazyPage.preload()` for flash-free SSR hydration to routing bonds, multi-paragraph prompt parsing to `@molecule/api-agent-transcript-claude-code`, and safer quick-start examples in provenance and margin-notes packages.

## 1.4.1

### Patch Changes

- Accepts the next major version of the framework binding.

## 1.4.0

### Minor Changes

- `MoleculeRouterProvider` gives `@molecule/app-solid` its router, a provider inside another joins it, and subscribers hear a navigation before the new page renders.

## 1.3.0

### Minor Changes

- Send signed-out visitors to the configured sign-in page when an unauthenticated GET returns 401, through `@molecule/app-routing`'s shared rule.

## 1.2.0

### Minor Changes

- Add `MemoryRouter`: Solid Router's memory router, keeping each entry's navigation state and key; the routing hooks throw an `I18nError` that names the routers to mount when the app has none.

### Patch Changes

- Requires `@solidjs/router` 0.16.1 or later, the first release that exports `RouterContext`.
- Report the location without the router's `base`, decode `getParams()` values as React Router does, and add `createHref` (the href `<A>` renders).

## 1.1.0

### Minor Changes

- Add defineRoute so Solid Router pages receive the decoded parameters declared by their path.
