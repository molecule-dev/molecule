# @molecule/app-routing-angular-router

## 1.5.0

### Minor Changes

- Add model-agnostic offline cache lookup to `@molecule/api-ai-summarization-llm`, single-parse `parseMarkdownBlocks` to `@molecule/app-markdown-marked`, `lazyPage.preload()` for flash-free SSR hydration to routing bonds, multi-paragraph prompt parsing to `@molecule/api-agent-transcript-claude-code`, and safer quick-start examples in provenance and margin-notes packages.

## 1.4.2

### Patch Changes

- Accepts the next major version of the framework binding.

## 1.4.1

### Patch Changes

- The routed view renders the matched page where it stands, with no element of its own, as React's Outlet does.

## 1.4.0

### Minor Changes

- `provideMoleculeRouter` gives `@molecule/app-angular` Angular Router's outlet as the routed view, and a provider in a route's `providers` calls its own `onRouterReady` once with the outer router.

## 1.3.0

### Minor Changes

- Send signed-out visitors to the configured sign-in page when an unauthenticated GET returns 401, through `@molecule/app-routing`'s shared rule.

## 1.2.0

### Minor Changes

- Add `createHref`: the href `routerLink` renders, with the `APP_BASE_HREF` base.

### Patch Changes

- The routing hooks throw an `I18nError` that names how to install the router when the app has none.

## 1.1.0

### Minor Changes

- Add defineRoute and injectRouteParams so Angular pages read the parameters declared by their path.
