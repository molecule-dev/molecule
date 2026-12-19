# @molecule/app-svelte

## 4.0.6

### Patch Changes

- Read and clean payment return query parameters via the active router before falling back to `window.location`.

## 4.0.5

### Patch Changes

- Persist the initiating OAuth provider in a first-party cookie alongside sessionStorage, adopt sessions during in-flight auth initialization, and improve mobile popup fallback recovery.

## 4.0.4

### Patch Changes

- Guard browser-only OAuth callback detection, global router bonding, and HTTP 401 redirect registration during SvelteKit SSR.

## 4.0.3

### Patch Changes

- Default `useAuth`, `useAuthClient`, `useUser`, and `UseAuthResult` user type parameter `T` to `UserProfile` instead of `unknown`, matching `@molecule/app-auth`.

## 4.0.2

### Patch Changes

- Refresh Svelte theme stores on subscription and support toggling providers that expose no theme list.

## 4.0.1

### Patch Changes

- Make type-only peer dependencies optional in framework bindings.

## 4.0.0

### Major Changes

- Makes chat, AI models and push optional for apps using the framework binding.

  Migrate chat to `import { useChat } from '@molecule/app-svelte/chat'`. Use `@molecule/app-svelte/ai-models` for model selection and `@molecule/app-svelte/push` for push. Wire chat with its dedicated provider and import agent identity defaults from `@molecule/app-ai-chat`.

## 3.18.0

### Minor Changes

- Check translation keys against every locale the app offers.

## 3.17.1

### Patch Changes

- Uses the dedicated feature imports from the framework binding.

## 3.17.0

### Minor Changes

- Adds dedicated imports for chat, AI models and push, with deprecated root aliases.

## 3.16.0

### Minor Changes

- Add a locale-reactive `useRichTranslation` hook for rich catalog messages.

## 3.15.1

### Patch Changes

- The `useLinkRouter` example is a Svelte 5 component that compiles as written.

## 3.15.0

### Minor Changes

- External links render without a router, and `useLinkRouter` provides the router for a destination.

## 3.14.1

### Patch Changes

- Documents that `PresentWhileContent` leaves the page when its only content is a component that renders nothing, where React keeps an empty wrapper.

## 3.14.0

### Minor Changes

- Add `ContentOrElse` and `isContentNode`, so content that renders nothing shows its fallback, and let `PresentWhileContent` take a `present` decision and link attributes.

## 3.13.0

### Minor Changes

- Add `PresentWhileContent`, an element in the page only while its content renders something, and `rendersContent`/`contentNodes` to read rendered content by React's `slot(node)` rule.

### Patch Changes

- Snippets render with `{@render x?.()}`, so a component whose node prop the consumer stops passing renders nothing instead of throwing.

## 3.12.0

### Minor Changes

- Add `BodyPortal`, which renders its children in `document.body` (or a given target) exactly as React's `createPortal` does, without moving any node Svelte placed.

## 3.11.0

### Minor Changes

- Declares each routing bond as an optional peer from the first version that gives this binding its router, so npm refuses an older bond instead of installing one whose router never mounts.

### Patch Changes

- Fixes the code examples in the package docs so each one compiles as written.
- The router errors also say when the app's routing bond is older than the binding, and how to update it.

## 3.10.0

### Minor Changes

- Add `RoutedView` and the router provider's `routedView` option for routing bonds; routing hooks show a new location with its params and query in the same update, and a missing router names the routing bond to mount.

## 3.9.0

### Minor Changes

- Adds `MoleculeProvider` and the per-service provider components (`AuthProvider`, `ThemeProvider`, …) with `@molecule/app-react`'s props; `MoleculeProvider` waits for the session by default when given `auth` (pass `awaitSession: false` to opt out), `setMoleculeContext` falls back to the bonded state provider, and hook result types take React's names, with the old ones kept as deprecated aliases.

## 3.8.0

### Minor Changes

- The form, theme, store and promise hooks and the auth stores behave as `@molecule/app-react`'s do, and the types their signatures use are exported.
- `Link` takes a bindable `ref` (the anchor), and writes the `href` the router writes for an app path, so a middle-click or a new tab under a base path or a hash history opens the page a click opens.

## 3.7.2

### Patch Changes

- `useAIModels` returns one empty `models` list, shared by every caller, while the catalog loads or after a failed fetch.
- `useAIModels` returns the same empty `models` list while the catalog loads or after a failed fetch, so its identity changes only with the catalog.
- Render cached sessions and signed-out pages on the first session read.

## 3.7.1

### Patch Changes

- Keep earlier loaded fields when a form receives independent field fills. Preserve unchanged dirty-field validation state and discard the previous draft when a record id changes.

## 3.7.0

### Minor Changes

- Add useOptimisticToggle for server-backed boolean controls with custom markup and queued, argument-free toggles.

## 3.6.0

### Minor Changes

- Add `Link` (Angular: the `<a molLink>` directive), an in-app anchor that navigates through the molecule router with react-router `<Link>`'s click rules.
- `useAIModels`, `useAuth`, `useForm`, `useHttp`, `useI18nError`, `useIsActive`, `useOAuth`, `useOptimisticValue`, `usePush`, `useStorageValue`, `useStoragePreference` and `useStore` accept each argument as a plain value or as the framework's reactive source (Vue ref or getter, Solid accessor, Svelte readable store, Angular signal) and follow changes on the same instance, as the React hooks follow a re-render.
- Requires `svelte` 5.7 or later (`useOAuth` keeps `providers` live with `createSubscriber`).

## 3.5.1

### Patch Changes

- The `svelte` peer range is `^5.0.0`: the components use Svelte 5 runes and do not run on Svelte 4.

## 3.5.0

### Minor Changes

- Add `useListRoute` (URL-backed pagination, filters and views, with a sign-in redirect for protected views) and `useConsumedSearchParam` (takes a one-time credential such as a reset token out of the URL), with the same options and results in every binding.

## 3.4.0

### Minor Changes

- Every hook, composable, store and service of `@molecule/app-react` now has a counterpart with the same name, options, results and errors, so an app can swap its framework binding without changing what it calls.

### Patch Changes

- `useTranslation().t` and `useT()` called in markup now re-render on a locale switch, and `createI18nStores().t` passes the `defaultValue` option through to the provider.

## 3.3.0

### Minor Changes

- Adds `useChat`, `useChatProvider`, `convergeHistory`, `localOnlyMessages`, `resetChatStoresForTests` and the agent identity defaults with React's behavior, backed by the shared chat session of `@molecule/app-ai-chat` (now a required peer, as is `@molecule/app-ai-models`); `useChat` accepts reactive options, and the composition root takes a `chat` provider.

## 3.2.5

### Patch Changes

- Rejections that were discarded silently are now logged, or kept as commented no-ops where ignoring them is correct.

## 3.2.4

### Patch Changes

- Declares an `exports` map with the `svelte` condition, so the Vite Svelte plugin resolves the package without a warning.

## 3.2.3

### Patch Changes

- Document access-only session revalidation and the current profile-save lifecycle in framework auth references.

## 3.2.2

### Patch Changes

- Align generated API documentation with source declarations and signatures.

## 3.2.1

### Patch Changes

- The README lists every member of long type declarations and keeps long descriptions whole.

## 3.2.0

### Minor Changes

- Add a sessionReady auth store for rendering after the initial session decision.

## 3.1.0

### Minor Changes

- Refresh late subscribers and deliver records through explicit `updateValues()` options.

## 3.0.0

### Major Changes

- Accept an ordinary `interface` as a form's values type: every form entrypoint now constrains it to the exported `FormValuesConstraint<T>` instead of `Record<string, unknown>`, while primitives, arrays, functions and `Date` stay rejected. Generic forwarders that name `Record<string, unknown>` or `object` must copy that constraint.

### Patch Changes

- Updated dependencies
  - @molecule/app-forms@2.0.0

## 2.0.1

### Patch Changes

- 2a74d83: Preserve generic type parameters and explicit types in API documentation.

## 2.0.0

### Patch Changes

- Updated dependencies
- Updated dependencies
  - @molecule/app-auth@3.0.0

## 1.0.5

### Patch Changes

- Accept `@molecule/app-auth` 2.x alongside 1.x. The auth types this package reads are
  unchanged across both majors.

## 1.0.3

### Patch Changes

- b8dd395: Framework auth bindings accept the app's own registration fields (`useAuth<MyUser, CustomRegister>()`, `createAuth<…>`, `createAuthStores<…>`, `MoleculeAuthService<…>` — a type alias or an interface), typing `register()` like the auth client's.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/app-auth@1.0.1
  - @molecule/app-device@1.0.1
  - @molecule/app-forms@1.0.1
  - @molecule/app-http@1.0.1
  - @molecule/app-i18n@1.0.1
  - @molecule/app-logger@1.0.1
  - @molecule/app-platform@1.0.1
  - @molecule/app-push@1.0.1
  - @molecule/app-routing@1.0.1
  - @molecule/app-state@1.0.1
  - @molecule/app-storage@1.0.1
  - @molecule/app-theme@1.0.1
  - @molecule/app-ui@1.0.1
  - @molecule/app-utilities@1.0.1
  - @molecule/app-version@1.0.1
