# @molecule/app-react

## 5.0.5

### Patch Changes

- Read and clean payment return query parameters via the active router before falling back to `window.location`.

## 5.0.4

### Patch Changes

- Persist the initiating OAuth provider in a first-party cookie alongside sessionStorage, adopt sessions during in-flight auth initialization, and improve mobile popup fallback recovery.

## 5.0.3

### Patch Changes

- Default `useAuth`, `useAuthClient`, `useUser`, and `UseAuthResult` user type parameter `T` to `UserProfile` instead of `unknown`, matching `@molecule/app-auth`.

## 5.0.2

### Patch Changes

- Pass the app's translation function directly to getErrorMessage.

## 5.0.1

### Patch Changes

- Make type-only peer dependencies optional in framework bindings.

## 5.0.0

### Major Changes

- Makes chat, AI models and push optional for apps using the framework binding.

  Migrate chat to `import { useChat } from '@molecule/app-react/chat'`. Use `@molecule/app-react/ai-models` for model selection and `@molecule/app-react/push` for push. Wire chat with its dedicated provider and import agent identity defaults from `@molecule/app-ai-chat`.

## 4.19.0

### Minor Changes

- Check translation keys against every locale the app offers.

## 4.18.0

### Minor Changes

- Adds dedicated imports for chat, AI models and push, with deprecated root aliases.

## 4.17.0

### Minor Changes

- Adds the anchored overlay and toast platform types and shares profile form submission across renderers.

## 4.16.1

### Patch Changes

- Renders a link's resolved href in the position of its destination prop.

## 4.16.0

### Minor Changes

- Export the React overlay platform types from `@molecule/app-react/overlay`, and render translated text on a React 18 server without the layout-effect warning. Requires `@molecule/app-ui` 1.9.0.

## 4.15.0

### Minor Changes

- Add a locale-reactive `useRichTranslation` hook for rich catalog messages.

## 4.14.0

### Minor Changes

- External links render without a router, and `useLinkRouter` provides the router for a destination.

## 4.13.0

### Minor Changes

- Add `slot` to `@molecule/app-react/render`: it returns `undefined` for a node prop that renders nothing, so a component treats `cond && <X/>`, `[]` and an omitted prop the same way.

## 4.12.1

### Patch Changes

- The `useForm` docs now say it needs no setup: until the app bonds a forms provider, the built-in one is used.

## 4.12.0

### Minor Changes

- Declares each routing bond as an optional peer from the first version that gives this binding its router, so npm refuses an older bond instead of installing one whose router never mounts.

### Patch Changes

- The router errors also say when the app's routing bond is older than the binding, and how to update it.

## 4.11.0

### Minor Changes

- Add `RoutedView` and the router provider's `routedView` option for routing bonds; routing hooks show a new location with its params and query in the same update, and a missing router names the routing bond to mount.

## 4.10.1

### Patch Changes

- Mark `ThemeProviderProps.initialTheme` deprecated: it is not read; pass `defaultTheme` to the theme provider instead.

## 4.10.0

### Minor Changes

- Add `Link` (`@molecule/app-react/link`), an in-app anchor that navigates through the molecule router under every routing bond, with react-router `<Link>`'s click rules; it forwards `ref` to the anchor.

## 4.9.0

### Minor Changes

- Add `useCommittedRef` under `@molecule/app-react/render`; `useHttp`, `useStorage` and `useProfileForm` use it, `useConsumedSearchParam` keeps its consumed value in state, and the `@molecule/app-routing` peer range is now `^1.2.0`.

## 4.8.0

### Minor Changes

- Add `useEffectEvent`, `useStableCallback` and `useValueAtKeyChange` under `@molecule/app-react/render`; `useForm`, `useHttp` and `useTranslation` no longer keep values from a render React discards, a locale switch runs a translated component once, and `useStoragePreference`, `useAIModels` and `useEditor` show the new key's, scope's or provider's value in the first render after it changes.
- `useStore` without a selector returns the store's own state type (a second type argument now requires a `selector`, typed by the new `SelectingStoreOptions`), and `usePromise` takes its result and parameter types from the wrapped function (`usePromise<T, A>`). `useTheme` reads a provider's optional `onThemeChange`/`getThemeName` through type guards.

### Patch Changes

- `useAIModels` returns one empty `models` list, shared by every caller, while the catalog loads or after a failed fetch.
- `useAIModels` returns the same empty `models` list while the catalog loads or after a failed fetch, so its identity changes only with the catalog.
- Render cached sessions and signed-out pages on the first session read.

## 4.7.3

### Patch Changes

- Document complete custom-account saves and live query mutations, with lifecycle regression coverage.

## 4.7.2

### Patch Changes

- Retain coverage for late server boolean snapshots and reloaded server-backed controls.

## 4.7.1

### Patch Changes

- Clarify that cached JWT tokens and user profiles restore synchronously without a request. Only token-only and cookie-only sessions need an asynchronous current-user request before their first session decision.
- Keep earlier loaded fields when a form receives independent field fills. Preserve unchanged dirty-field validation state and discard the previous draft when a record id changes.

## 4.7.0

### Minor Changes

- Add useOptimisticToggle for server-backed boolean controls with custom markup and queued, argument-free clicks.

## 4.6.0

### Minor Changes

- Export `UseOAuthConfig`, the `useOAuth` configuration type, under the same name in every framework binding.

## 4.5.0

### Minor Changes

- Add `useListRoute` (URL-backed pagination, filters and views, with a sign-in redirect for protected views) and `useConsumedSearchParam` (takes a one-time credential such as a reset token out of the URL), with the same options and results in every binding.

## 4.4.0

### Minor Changes

- `useTranslation()`, `useT()`, `useLocale()` and `useDirection()` read the bonded i18n provider when no `I18nProvider` is mounted, instead of throwing.

### Patch Changes

- Every error and label these packages show has one English text that matches its locale bond and is translated in every supported language; values are passed as {{placeholders}} instead of being written into the English.

## 4.3.1

### Patch Changes

- Requires `@molecule/app-ai-chat` ^1.8.0, the release that supplies `createChatSession`.

## 4.3.0

### Minor Changes

- `useChat` now wraps the shared `createChatSession` from `@molecule/app-ai-chat`, which is now a required peer.

## 4.2.0

### Minor Changes

- `useOAuth` accepts a `navigate` option that receives the provider URL for the full-page redirect and the blocked-popup fallback, for an in-app browser on native.

### Patch Changes

- `useOAuth` and `useVerifyPaymentReturn` no longer call their callbacks or rewrite the URL after the component unmounts; the session and profile still update.
- `useEditor` reads `activeFile` from the provider's tab list at mount and after every tab action, including `openDiff` and `closeDiff`.

## 4.1.2

### Patch Changes

- A chat stream that drops after the user switched conversations no longer merges the previous conversation's history into the new one.
- `useChat` sends a message in a newly opened conversation while the previous conversation's reply is still streaming, instead of queueing it forever.
- `UseTranslationResult` documents each field, including that `t` is a new function after a locale change while `useT()` keeps one.

## 4.1.1

### Patch Changes

- `useStorageValue` ends loading when a write lands before the first read, starts over on a new key, and reads once for an inline object `defaultValue`. `useWorkspace` reads the full state from providers with `getState()`. `usePush`, `useVerifyPaymentReturn` and `useChat` log the failures they used to drop, and `useOAuth` translates its generic failure message (`react.error.oauthFailed`).

## 4.1.0

### Minor Changes

- Preserve dirty fields during hydration by default, with form state tuples and explicit record identity resets.

## 4.0.0

### Major Changes

- Wait for initial session restoration in React auth providers by default, with an explicit opt-out for public shells and synchronous server rendering.

## 3.5.0

### Minor Changes

- Keep saved profiles current in React auth hooks and account settings, guard against stale session reads, and revalidate access-only sessions.

## 3.4.4

### Patch Changes

- Align generated API documentation with source declarations and signatures.

## 3.4.3

### Patch Changes

- Add payload-first `mapRequestBody(payload, kind)` auth serialization while preserving the legacy `requestBody(kind, payload)` callback. Prefer the one-argument payload adapter in authored examples and hook guidance.

## 3.4.2

### Patch Changes

- useChat: a resumed chat stream now has the same stall watchdog as a send, and an open stream that falls silent while the push channel keeps delivering its turn is aborted and resumed instead of leaving the chat frozen.

## 3.4.1

### Patch Changes

- Document optimistic toggles with server-confirmed counts, queued clicks, and loading boundaries.

## 3.4.0

### Minor Changes

- Keep acknowledged changes when a later request in an optimistic commit fails.

## 3.3.1

### Patch Changes

- The README lists every member of long type declarations and keeps long descriptions whole.

## 3.3.0

### Minor Changes

- Add `useOptimisticValue`, the React hook for `createOptimisticValue` from `@molecule/app-state`.

## 3.2.0

### Minor Changes

- Add `SessionReady` and `MoleculeProvider` `awaitSession` to hold initial rendering while authentication status is loading.

### Patch Changes

- `useHttp` and its method hooks show only the newest request's answer, so an older response that arrives late no longer replaces newer data or clears `loading` early.

## 3.1.0

### Minor Changes

- Apply changed form values to pristine fields while preserving dirty edits with `keepDirtyValues`.

### Patch Changes

- Own validation and submit errors by field revisions, and preserve edited profile fields and composite values through late records.
- Verification badges now preserve and display non-blocking render-check-unavailable advisories.
- Make the React quickstart strictly compilable and document nullable profiles during unavailable restores.
- Document the three-way session-restore decision and test guarded and public rendering during restore.
- Keep reset and async default baselines intact when unchanged external values render again.

## 3.0.2

### Patch Changes

- Expose the promise returned by `useForm().handleSubmit` handlers.

## 3.0.1

### Patch Changes

- Clarify pending button interactions and asynchronous action status.

## 3.0.0

### Major Changes

- Accept an ordinary `interface` as a form's values type: every form entrypoint now constrains it to the exported `FormValuesConstraint<T>` instead of `Record<string, unknown>`, while primitives, arrays, functions and `Date` stay rejected. Generic forwarders that name `Record<string, unknown>` or `object` must copy that constraint.

### Patch Changes

- Updated dependencies
  - @molecule/app-forms@2.0.0

## 2.1.0

### Minor Changes

- Add `useStoragePreference`, a React subscription over the storage preference snapshot that converges an asynchronous provider's hydration without remounting and keeps a local edit ahead of a stale read. `useStorageValue` now ignores an initial read that a newer local write superseded, and syncs changes through the provider instead of the browser `storage` event.

## 2.0.1

### Patch Changes

- 2a74d83: Preserve generic type parameters and explicit types in API documentation.

## 2.0.0

### Patch Changes

- Updated dependencies
- Updated dependencies
  - @molecule/app-auth@3.0.0

## 1.11.0

### Minor Changes

- `useT()` re-renders on locale changes while keeping one stable function identity, and accepts an inline fallback as its second argument (`t('key', 'English text')`); `useT()` and `useTranslation()` no longer miss a locale switch or new translations from another component's mount effect.

### Patch Changes

- Add an optional provider revision that lets `useT` and `useTranslation` observe translation changes announced before their listener exists, including from a child's layout effect or while a hidden `<Activity>` tree has its effects unmounted.

## 1.10.2

### Patch Changes

- Accept `@molecule/app-auth` 2.x alongside 1.x. The auth types this package reads are
  unchanged across both majors.

## 1.10.0

### Minor Changes

- Keep profile saves and form completion in the same session when editable account fields change.

## 1.9.0

### Minor Changes

- dece7ff: Add a bonded profile form hook that preserves edits during hydration and publishes saved user state.

### Patch Changes

- 4bd4b39: Discard profile submissions when form ownership changes during asynchronous validation.

## 1.8.0

### Minor Changes

- c78c76f: Create form controllers through the bonded forms provider by default, so `useForm({ defaultValues })` works without passing `createForm`; an explicit factory still overrides it.

### Patch Changes

- c71c009: Keep `useHttp`'s `execute` stable across rerenders and inline options so it can be listed in a `useEffect` dependency array without repeating its request; headers, body, signal and callbacks are read from the latest committed render when it runs.

## 1.7.1

### Patch Changes

- 3af014f: Stabilize form subscriptions, preserve provider field state, and make field registration names optional when supplied separately.
- e0f81b6: `useAuth()` and `useSignup()` accept the app's own registration fields (`useAuth<MyUser, CustomRegister>()`, a type alias or an interface), typing `register()`/`signup()` like the auth client's `register()`.

## 1.7.0

### Minor Changes

- 0f4fb2f: Show context composition and background progress, and support durable editable messages queued during active turns.

## 1.6.7

### Patch Changes

- 9883b58: `AuthClientConfig` accepts the app's user type, so `mapAuthResponse` is checked against the same profile `createJWTAuthClient` returns; `useAuth()` now exposes `setSession` for adopting a caller-issued session in one update.
- 8c20e8d: Clarify custom response envelope handling and account registration examples.

## 1.6.6

### Patch Changes

- f1a9581: `useAuth()` returns `status` directly, so a guard or page reads the session state without unpacking `state`.
- a139b9c: `useAuth()` re-renders when only `status` changes, so a session check that reports `'unavailable'` with an unchanged user is no longer dropped.

## 1.6.5

### Patch Changes

- 21d724d: `useStore(store)` no longer requires a `StateProvider`: it subscribes to the store it is handed, so a store made by a provider package's own `createStore()` / `createStoreWithActions()` works with no state bond. `useStateProvider()` still throws outside a provider, and its message now names the fix — which provider to render, and the import for it.

## 1.6.4

### Patch Changes

- 7b77ed5: `setupAllDefaultBonds()` now bonds a state provider, and `<MoleculeProvider>` supplies the React state context from it, so `createStore()` + `useStore()` work in a scaffolded app without wiring a state bond or passing a `state` prop; `@molecule/app-state`'s Quick Start no longer creates a store at module scope, where it would throw before the providers are set up.

## 1.6.3

### Patch Changes

- 60d0840: The README documents every export with its signature, parameters and return value, namespace members included.

## 1.6.2

### Patch Changes

- 1630c79: Voice-dictated messages now carry a red mic badge in the chat: text dictated through the mic button flags the sent message `viaDictation` (persisted server-side, so the badge survives a reload), and the message header renders a muted-red mic beside the author name — same 16px icon box as the other header glyphs, with a "Dictated by voice" tooltip.

## 1.6.1

### Patch Changes

- ae549bc: A tool result that arrives before its message is attached to the newest pending call, never to an older finished one.
- 83e8d04: A recovered provider blip no longer ends the turn in the chat; an interrupted tool call is shown as interrupted, not done; a failed subagent shows one plain line.

## 1.6.0

### Minor Changes

- 9194e79: Work that outlives the tool call that started it is now visible: a `background_task` stream event carries each detached command or subagent, `useChat` exposes them as `backgroundTasks`, and the chat panel shows what is running, for how long, and how each one ended.

### Patch Changes

- 5526548: Applying a server transcript to a live chat can no longer rewind it. Every path that reloads history — the page-lifecycle reconcile, the remote-turn poll, the dropped-stream reconcile and the resume poll — now converges through one function that keeps the further-along copy of each message, so a turn the server has not persisted yet stays on screen and a card the user has just answered is never shown as unanswered again.
- f5b9f0a: Reconciling chat history no longer drops messages the server has not persisted yet. A page-lifecycle event or a push-channel reconnect arriving between a send and its persist replaced the view with the server transcript plus only the queued messages, so a just-sent message and any session-local card disappeared until the next poll restored them.

## 1.5.0

### Minor Changes

- Limit errors now carry `billingAction` and `upgradeTier`, and the IDE passes them together with `limitType` to `buildUpgradeCta`, so the host renders the call-to-action that matches the user's billing state instead of a generic upgrade button.

## 1.4.3

### Patch Changes

- 73962e5: `useTheme()` hydrates with the provider's server theme and switches to the live one after, so a persisted or OS-preferred theme no longer causes a hydration mismatch on prerendered pages.

## 1.4.2

### Patch Changes

- dde78a9: `useChat`: the server's persisted mode is applied on every history load and reconnect, including `execute`, so a tab that missed the live plan-to-build switch no longer stays in plan mode.

## 1.4.1

### Patch Changes

- bd0db0d: `useChat`: merging the server's history no longer keeps the optimistic copy of a message the server already holds, so a conversation's first message renders once.

## 1.4.0

### Minor Changes

- eded2d3: Adds a side-channel send for human-to-human chat messages (e.g. team notes): `ChatProvider.sendSideMessage` (optional, implemented by the HTTP bond on an independent request lifecycle) and a `sideChannel` option on `useChat`'s `sendMessage`. A side-channel message goes out immediately even while a turn is streaming — it never queues behind the active turn, never aborts the live stream, and never disrupts remote-turn tracking. Callers fall back to the normal send path on providers without side-channel support.

## 1.3.1

### Patch Changes

- 77b62e0: Chat broadcasts missed while the push channel was down (e.g. a teammate's note against a backgrounded tab) are reconciled from the persisted transcript when the channel reconnects.

## 1.3.0

### Minor Changes

- 583cd49: Live collaborative chat streaming: pushed broadcast frames from a turn running elsewhere (a teammate's send, another tab) render in real time — text and thinking deltas, tool activity, verification, completion — via the new `useChat.applyRemoteEvent` ingestion path, with a `readOnly` watcher mode for viewers and a progress-preserving history reconcile. Agent-setting changes (model, effort, fast mode, max tool loops, processing region, auto-fix, auto-approve) surface as shared, attributed transcript cards through the new `setting` card kind.

## 1.2.0

### Minor Changes

- d15589c: Add team-only chat messages: `ChatMessage` gains a `teamOnly` flag (a human-only note the model never sees, rendered with author attribution) and the chat stream gains a `{ type: 'message'; message: ChatMessage }` event that appends a complete, non-streaming message to the transcript. The React `useChat` binding handles the new event via `appendCompleteMessage`, with the same id-based dedupe as card messages so a live team note is byte-identical to what history reloads.

## 1.1.1

### Patch Changes

- 8c4c483: useChat: the auto-retry after a 5XX / transport drop now runs up to 8 attempts (5s, 10s, 20s, then 30s holds) so an interrupted turn resumes across a server restart.

## 1.1.0

### Minor Changes

- 49f6145: Adds `useVerifyPaymentReturn`, which confirms a purchase with `POST /users/:id/verify-payment/:provider` after a payment provider redirects back to the app, reading the transaction id a provider left in the query.

## 1.0.3

### Patch Changes

- useChat: re-check stream liveness when the app returns to the foreground, so a chat stream killed by a short screen lock is aborted and resumed within the silence threshold instead of waiting on the stall watchdog.

## 1.0.2

### Patch Changes

- 72d3985: `useChat` now recovers a chat stream interrupted by a screen lock or a backgrounded page, resuming from the server instead of staying silent until the stall watchdog fires.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/app-ai-chat@1.0.1
  - @molecule/app-ai-models@1.0.1
  - @molecule/app-auth@1.0.1
  - @molecule/app-code-editor@1.0.1
  - @molecule/app-device@1.0.1
  - @molecule/app-forms@1.0.1
  - @molecule/app-http@1.0.1
  - @molecule/app-i18n@1.0.1
  - @molecule/app-ide@1.0.1
  - @molecule/app-live-preview@1.0.1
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
