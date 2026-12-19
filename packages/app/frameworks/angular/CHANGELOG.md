# @molecule/app-angular

## 4.0.4

### Patch Changes

- Read and clean payment return query parameters via the active router before falling back to `window.location`.

## 4.0.3

### Patch Changes

- Persist the initiating OAuth provider in a first-party cookie alongside sessionStorage, adopt sessions during in-flight auth initialization, and improve mobile popup fallback recovery.

## 4.0.2

### Patch Changes

- Default `useAuth`, `useAuthClient`, `useUser`, and `UseAuthResult` user type parameter `T` to `UserProfile` instead of `unknown`, matching `@molecule/app-auth`.

## 4.0.1

### Patch Changes

- Make type-only peer dependencies optional in framework bindings.

## 4.0.0

### Major Changes

- Makes chat, AI models and push optional for apps using the framework binding.

  Migrate chat to `import { useChat } from '@molecule/app-angular/chat'`. Use `@molecule/app-angular/ai-models` for model selection and `@molecule/app-angular/push` for push. Wire chat with its dedicated provider and import agent identity defaults from `@molecule/app-ai-chat`.

## 3.18.0

### Minor Changes

- Check translation keys against every locale the app offers.

## 3.17.0

### Minor Changes

- Adds dedicated imports for chat, AI models and push, with deprecated root aliases.

## 3.16.1

### Patch Changes

- Support Angular's server DOM when restoring the placement of detached hosts.

## 3.16.0

### Minor Changes

- Add a locale-reactive `useRichTranslation` hook for rich catalog messages.

## 3.15.0

### Minor Changes

- External links render without a router, and `useLinkRouter` provides the router for a destination.

## 3.14.0

### Minor Changes

- Add `MolLazy`, `MolSlotCopy`, `rendersNode`, `isElementChild` and `slotElement`, so slot content is created only where and while a component shows it, as React mounts it.

## 3.13.0

### Minor Changes

- Add renderedParent, which finds an element's parent in the rendered tree even when a host has left the page, and setHostRoot, which sends what a caller binds on such a host's tag (attributes, classes, styles, listeners) to the element that stands in for it; RoutedView now renders the page with no element of its own.
- Add usePlacement and its MolPlacement host directive, which rerun a component's placement whenever the projected content it read changes, and placeElementBefore and placeContentBefore, which keep an element or a slot's content in front of the host through inserts, moves and removal; the free hasContent export is deprecated.

### Patch Changes

- Content and elements rendered outside their place now leave the page with the view that held it, including a dialog opened inside a dialog.
- placeContent accepts an absent element as the node to insert before, a projected component that renders nothing counts as content, and setElementPresent takes an element rendered elsewhere out of the page.

## 3.12.1

### Patch Changes

- A projected component that injects its view container no longer throws while its host is outside the DOM.

## 3.12.0

### Minor Changes

- Add provideDomPlacement with useHostPresence, setElementPresent, placeElement, placeContent and WrappedChildren, so components render React's DOM without moving nodes Angular placed.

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

- `provideMolecule({ auth })` now holds bootstrap until the session restore settles by default, as React's `MoleculeProvider` does; pass `awaitSession: false` to render at once. Adds the `./link` entry and the exported `LinkProps`, `SessionReadyProps`, `UseTFunction` and `UseWorkspaceResult` types.

## 3.8.0

### Minor Changes

- The forms, theme, translation, store and async hooks behave as `@molecule/app-react`'s do, and the types their signatures use are exported.

### Patch Changes

- `Link` writes the `href` the router writes for an app path, so a middle-click, a new tab or a copied link under a base path or a hash history opens the page a click opens.

## 3.7.2

### Patch Changes

- `useAIModels` returns one empty `models` list, shared by every caller, while the catalog loads or after a failed fetch.
- `useAIModels` returns the same empty `models` list while the catalog loads or after a failed fetch, so its identity changes only with the catalog.
- Render cached sessions and signed-out pages on the first session read.

## 3.7.1

### Patch Changes

- Resolve the provider-missing error messages through literal `angular.error.*` translation keys, so the locale bond's translation applies in every language.
- Keep earlier loaded fields when a form receives independent field fills. Preserve unchanged dirty-field validation state and discard the previous draft when a record id changes.

## 3.7.0

### Minor Changes

- Add useOptimisticToggle for server-backed boolean controls with custom markup and queued, argument-free toggles.

## 3.6.0

### Minor Changes

- Add `Link` (Angular: the `<a molLink>` directive), an in-app anchor that navigates through the molecule router with react-router `<Link>`'s click rules.
- `useAIModels`, `useAuth`, `useForm`, `useHttp`, `useI18nError`, `useIsActive`, `useOAuth`, `useOptimisticValue`, `usePush`, `useStorageValue`, `useStoragePreference` and `useStore` accept each argument as a plain value or as the framework's reactive source (Vue ref or getter, Solid accessor, Svelte readable store, Angular signal) and follow changes on the same instance, as the React hooks follow a re-render.
- Export `UseOAuthConfig`, the `useOAuth` configuration type, under the same name in every framework binding.

## 3.5.0

### Minor Changes

- Add `useListRoute` (URL-backed pagination, filters and views, with a sign-in redirect for protected views) and `useConsumedSearchParam` (takes a one-time credential such as a reset token out of the URL), with the same options and results in every binding.

## 3.4.0

### Minor Changes

- Every hook, composable, store and service of `@molecule/app-react` now has a counterpart with the same name, options, results and errors, so an app can swap its framework binding without changing what it calls.

### Patch Changes

- Every error and label these packages show has one English text that matches its locale bond and is translated in every supported language; values are passed as {{placeholders}} instead of being written into the English.
- UI components re-render their translated text on a locale switch, as `@molecule/app-ui-react` does; `@molecule/app-angular`'s `useTranslation().t` and `useT()` make the view that calls them follow a locale switch.

## 3.3.1

### Patch Changes

- The `@angular/*` peer ranges now accept every Angular 22 release, including the 22.2.3 these packages are tested with, and `createChangePasswordState` / `createPasswordResetState` accept the client `AUTH_CLIENT` provides.

## 3.3.0

### Minor Changes

- Adds `useChat`, `useChatProvider`, `convergeHistory`, `localOnlyMessages`, `resetChatStoresForTests` and the agent identity defaults with React's behavior, backed by the shared chat session of `@molecule/app-ai-chat` (now a required peer, as is `@molecule/app-ai-models`); `useChat` accepts reactive options, and the composition root takes a `chat` provider.

### Patch Changes

- `provideMolecule({ i18n })` now stops listening for locale changes when the app is destroyed.

## 3.2.4

### Patch Changes

- Rejections that were discarded silently are now logged, or kept as commented no-ops where ignoring them is correct.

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

- Add an optional bootstrap hold while the initial auth session status is loading.

## 3.1.0

### Minor Changes

- Deliver late records through explicit `updateValues()` options instead of ignored reactive creation options.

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
