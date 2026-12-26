# @molecule/app-routing-vue-router

## 1.5.0

### Minor Changes

- Add model-agnostic offline cache lookup to `@molecule/api-ai-summarization-llm`, single-parse `parseMarkdownBlocks` to `@molecule/app-markdown-marked`, `lazyPage.preload()` for flash-free SSR hydration to routing bonds, multi-paragraph prompt parsing to `@molecule/api-agent-transcript-claude-code`, and safer quick-start examples in provenance and margin-notes packages.

## 1.4.2

### Patch Changes

- Unwrap Vue reactive proxies before writing history state in `@molecule/app-routing-vue-router` and store `useRouter()` snapshots in `shallowRef` in `@molecule/app-vue` so forwarding `location.state` never triggers `DataCloneError` in `history.replaceState`.

## 1.4.1

### Patch Changes

- Accepts the next major version of the framework binding.

## 1.4.0

### Minor Changes

- `MoleculeRouterProvider` gives `@molecule/app-vue` its router and Vue Router's `RouterView` as the routed view.

## 1.3.0

### Minor Changes

- Send signed-out visitors to the configured sign-in page when an unauthenticated GET returns 401, through `@molecule/app-routing`'s shared rule.

## 1.2.0

### Minor Changes

- Add `Router.createHref` and the shared `@molecule/app-routing/bond-utilities` path helpers; named-route and missing-param errors are `I18nError`.

### Patch Changes

- Requires Vue 3.4.20 or later, the first release that exports `DefineSetupFnComponent`.
- The routing hooks throw an `I18nError` that names how to install the router when the app has none.

## 1.1.0

### Minor Changes

- Add defineRoute so Vue Router pages receive the parameters declared by their path.

## 1.0.9

### Patch Changes

- Before Vue Router's first navigation, the location and params are read from the address being opened instead of Vue Router's start route.

## 1.0.8

### Patch Changes

- Navigation state of any kind stays with its history entry and the location key names the entry, so Back returns the state and key it had. `useListRoute` in the React Router bond is built on `resolveListRoute` from `@molecule/app-routing`.

## 1.0.7

### Patch Changes

- Every error and label these packages show has one English text that matches its locale bond and is translated in every supported language; values are passed as {{placeholders}} instead of being written into the English.

## 1.0.6

### Patch Changes

- Peer dependency ranges now include the versions these packages are tested with (vue-router 5, better-sqlite3 13).

## 1.0.5

### Patch Changes

- Align generated API documentation with source declarations and signatures.

## 1.0.4

### Patch Changes

- Preserve authored TypeScript declarations in generated API documentation.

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
