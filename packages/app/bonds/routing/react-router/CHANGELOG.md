# @molecule/app-routing-react-router

## 1.11.2

### Patch Changes

- Add dependency-isolated annotated static publishing (`./annotated`) and margin-notes Playwright assertions (`./testing`), fix mobile margin-notes scroll and light-theme dark-OS contrast, and clarify core AI, resource, routing, editor, and ClassMap contracts.

## 1.11.1

### Patch Changes

- Add typed inner-target attribute builder, idempotent merge, and single-escape serializer helpers to `@molecule/app-margin-notes-html`, make an explicitly empty `summarizers: []` cache-first and network-free by default in `@molecule/api-ai-summarization-llm`, and publish concise API contracts across summarization, resource, query, routing, UI, and E2E fixture packages.

## 1.11.0

### Minor Changes

- Add model-agnostic offline cache lookup to `@molecule/api-ai-summarization-llm`, single-parse `parseMarkdownBlocks` to `@molecule/app-markdown-marked`, `lazyPage.preload()` for flash-free SSR hydration to routing bonds, multi-paragraph prompt parsing to `@molecule/api-agent-transcript-claude-code`, and safer quick-start examples in provenance and margin-notes packages.

## 1.10.2

### Patch Changes

- Accepts the next major version of the framework binding.

## 1.10.1

### Patch Changes

- Requires `@molecule/app-http` 1.10.0 or later, the first release that declares what it uses.

## 1.10.0

### Minor Changes

- Add `StaticRouter` and `StaticRouterProvider`, which give a server render the molecule router.

## 1.9.0

### Minor Changes

- `MoleculeRouterProvider` gives `@molecule/app-react` its router and React Router's `Outlet` as the routed view; the bond's router components and data-router `RouterProvider` render one, a provider inside another joins it, and `useMoleculeRouter().getParams()` answers with the params of the calling component's route.

## 1.8.1

### Patch Changes

- Send signed-out visitors to the configured sign-in page when an unauthenticated GET returns 401, through `@molecule/app-routing`'s shared rule.

## 1.8.0

### Minor Changes

- Send signed-out visitors to the configured sign-in page when an unauthenticated GET returns 401.

## 1.7.0

### Minor Changes

- Add `Router.createHref` and the shared `@molecule/app-routing/bond-utilities` path helpers; named-route and missing-param errors are `I18nError`.

## 1.6.0

### Minor Changes

- Share one URL state between filter links and results, and build typed links from route declarations.

### Patch Changes

- `onRouterReady` fires once per router, StrictMode included; `useConsumedSearchParam` uses the shared `@molecule/app-routing` implementation, and the `@molecule/app-routing` peer range is now `^1.2.0`.

## 1.5.0

### Minor Changes

- Render URL-backed list navigation as a styled list while keeping destinations and pagination linked.
- Pass typed route parameters directly to page components declared with defineRoute.
- Add defineRoute so React Router pages receive the parameters declared by their path.

## 1.4.2

### Patch Changes

- Keep collection status tied to the current view and verify collection requests follow path selections.

## 1.4.1

### Patch Changes

- Verify that sibling list-view links retain their declared destinations as the active view changes.

## 1.4.0

### Minor Changes

- Add ListRouteNav for URL-selected list navigation. One declaration keeps every choice visible, generates router links, and resets pagination when changing views. Local UI Tabs remain independent.

## 1.3.0

### Minor Changes

- Navigation state of any kind stays with its history entry and the location key names the entry, so Back returns the state and key it had. `useListRoute` in the React Router bond is built on `resolveListRoute` from `@molecule/app-routing`.

## 1.2.6

### Patch Changes

- Components read translations through `useTranslation()`, so their text changes language the moment the locale switches instead of on their next unrelated re-render.

## 1.2.5

### Patch Changes

- Clarify minimal list pagination, path parameter preservation, and query ordering with exact URL examples.

## 1.2.4

### Patch Changes

- Document one `useListRoute` config serving `/`, query views and a path view such as `/topics/:topic`, so every tab link comes from `href`.

## 1.2.3

### Patch Changes

- Align generated API documentation with source declarations and signatures.

## 1.2.2

### Patch Changes

- Allow routing hooks to work inside any React Router router without MoleculeRouterProvider.

## 1.2.1

### Patch Changes

- Keep consumed credentials associated with their history entries during Back and Forward navigation.

## 1.2.0

### Minor Changes

- Add router wrappers that keep the URL and rendered page in step, a `lazyPage` helper that gives each on-demand page its own Suspense boundary, and a `/dom` entry for `RouterProvider` and `HydratedRouter`.
- Add a router-aware hook that retains consumed credential parameters in component state while removing them from the address.

### Patch Changes

- `lazyPage` accepts pages declared with an optional props parameter.
- Verify `useListRoute` direct catalog pages, category pagination, filter/view resets, and signed-out protected-view redirects.
- Preserve the main, `/dom`, and deep `dist` JavaScript and declaration paths for existing `import`, `require`, and TypeScript consumers.

## 1.1.3

### Patch Changes

- Preserve authored TypeScript declarations in generated API documentation.

## 1.1.2

### Patch Changes

- Document list routes that wait for restored account state before starting a viewer-specific request.

## 1.1.0

### Minor Changes

- a7283cb: Add URL-backed list pagination, filters, route selections and authentication readiness.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/app-i18n@1.0.1
  - @molecule/app-routing@1.0.1
