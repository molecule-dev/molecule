/**
 * Client-side authentication interface for molecule.dev.
 *
 * Provides a unified auth API that works across different auth strategies
 * (JWT, session, OAuth, etc.): `createJWTAuthClient` builds a fetch-based
 * client; `setClient`/`getClient` bond it; `login`/`logout`/`register`/
 * `isAuthenticated`/`getUser` delegate to the bonded client. Framework
 * bindings (e.g. `AuthProvider`/`useAuth` in `@molecule/app-react`) wrap the
 * same client.
 *
 * **What this client already handles**
 * - `getAccessToken()` returns a stored token immediately, even while restore is pending.
 * - Current-user 401/403 ends a session by default; network and 5xx failures retain it.
 *   Set `currentUserRejectionStatuses` when that endpoint uses additional 4xx codes.
 * - `requestTimeout` bounds each complete auth request (default 10000 ms), including
 *   its response body. A restore timeout retains the candidate as `'unavailable'`.
 * - `tokenKey`/`storagePrefix`, `authScheme`, `mapAuthResponse`,
 *   `currentUserEndpoint`, and `profileEndpoint`/`profileUpdateMethod` adapt the API.
 * - `updateProfile(patch)` saves through the configured transport, then stores and
 *   publishes the server profile. A custom HTTP save must call `setUser(savedUser)`
 *   with its canonical response before navigating; otherwise `getUser()` and the
 *   framework's `useAuth().user` still hold the old profile on the next visit.
 * - `logout()` clears the local session and revokes server credentials
 *   best-effort before resolving (never rejects on 404/network failure); await
 *   `logout()` before navigating so subsequent loads do not fire stale
 *   authenticated requests. `refresh()` exchanges a refresh credential, or
 *   re-reads `currentUserEndpoint` with the existing bearer or cookie. That
 *   read updates the profile but does not renew the bearer. Optional
 *   auto-refresh requires a stored refresh token.
 * - React's `AuthProvider` and `MoleculeProvider` wait for initial restoration
 *   by default. `awaitSession={false}` opts into an ungated public shell or
 *   synchronous SSR; a route guard decides redirects.
 *
 * A token nested in the user, a custom key and current-user route, a PUT update,
 * and `Authorization: Token <jwt>` need configuration, not another session layer:
 *
 * ```typescript
 * import { createJWTAuthClient } from '@molecule/app-auth'
 * const client = createJWTAuthClient({
 *   tokenKey: 'app.jwt',
 *   authScheme: 'Token',
 *   currentUserEndpoint: '/user',
 *   profileEndpoint: '/user',
 *   profileUpdateMethod: 'PUT',
 *   mapAuthResponse: (data) => {
 *     const { token, ...user } = (data as { user: { token: string; id: string } }).user
 *     return { accessToken: token, user }
 *   },
 * })
 * ```
 *
 * **In a scaffolded app, keep the generated auth bond.** It already creates and
 * bonds one client from `authConfig`; adapt that config and read the session through
 * `MoleculeProvider`/`useAuth()` instead of adding another session layer. In an existing
 * app without that bond, create the client once at startup with
 * `setClient(createJWTAuthClient({ baseURL, authScheme: 'Token', storage:
 * createBrowserStorageAdapter() }))`, or `createDefaultAuthClient(authConfig)`
 * from `@molecule/app-bonds-default-react`. The bond's
 * HTTP-sync variants also register `whenRestored()` as the request gate.
 *
 * Sharing `tokenKey` with the bonded client does not make another context or
 * provider an adapter. A context with copied `user` and `status`, local token
 * helpers, or a separate restore effect is still a second session store, even
 * when it uses the same storage key. Keep view adapters and debug bridges beside
 * the bond, but have them read the bonded client or framework binding instead of
 * mirroring session state.
 *
 * **The first session read restores a stored token and cached user synchronously.**
 * The first render can use the cached user immediately. Verification of an
 * expired or opaque token can run asynchronously. Without a token or cookie
 * session candidate, the client reports `'unauthenticated'` immediately.
 * Cookie-only and token-only restores use an asynchronous `currentUserEndpoint`
 * request (default `/users/me`).
 * The default `cookieRestore: 'hint'` requires a readable `mol_auth=1` cookie
 * set by the API alongside the HttpOnly cookie. For an external cookie API
 * without that convention, configure `storage: 'memory'`,
 * `cookieRestore: 'always'`, and its `currentUserEndpoint`. Keep the HTTP
 * client's `withCredentials: true`. This explicit policy also probes anonymous
 * loads; a local sign-out suppresses further probes until sign-in succeeds. With only an access token,
 * it loads and maps the profile from that endpoint once before deciding the
 * session: an explicit rejection clears the token; network/5xx failures retain it as
 * `unavailable`. `AuthClientConfig.storage` is
 * the config field that decides which route a reload takes. A store written
 * beside the client answers requests before its own restore settles: the first
 * authenticated page renders signed-out, and its 401 signs the user out for
 * good.
 *
 * **Calling `initialize()` is optional — initialization is lazy and idempotent.**
 * The first read of the client (`getState()`, `subscribe()`/`onAuthChange()`, a
 * `useAuth()` mount, `isAuthenticated()`, `getUser()`) starts the same one restore,
 * and each explicit `initialize()` joins that restore. A framework provider
 * that reads the session starts restoration even when the app's entry file
 * only mounts the root component.
 *
 * **Never fetch viewer-dependent data before the restore settles.** A
 * component effect that runs on mount fires while `initialize()` is still
 * restoring, so its request leaves without the `Authorization` header and the
 * server answers for an anonymous viewer — saved preferences appear unset and
 * account-specific controls show anonymous defaults. On localhost the restore usually wins this race;
 * over the network it does not, so the bug appears only on the deployed URL.
 * Gate the fetch on the auth state being settled (`state.initialized`), or let
 * the HTTP client do it: `@molecule/app-bonds-default-react` registers
 * `whenRestored()` as the gate so every request waits for the restore.
 * Waiting for the restore does NOT attach its token: a separately created HTTP
 * client needs
 * `createDefaultHttpClientWithAuthBearer({ baseURL, getToken: () => authClient.getAccessToken(), authScheme })`
 * from `@molecule/app-bonds-default-react` plus
 * `setAuthGate(() => authClient.whenRestored())` from `@molecule/app-http` — or
 * the auth client built with `createDefaultAuthClientWithHttpSync`, which
 * mirrors the token into the bonded client.
 *
 * **`getState().status` is the session state to render, in one value.**
 * `'loading'` (no decision yet) → `'authenticated'` / `'unauthenticated'`, and
 * `'unavailable'` when a stored session exists but the server could not confirm it.
 * **A stored token AND a stored user make the FIRST render `'authenticated'`**:
 * the first state read or `initialize()` sets that state synchronously and
 * any needed verification runs asynchronously. Never hold the first paint on
 * `validateSession()` or a `/me` request of your own — a protected page then pays
 * an API round trip on every navigation. Route
 * guards read this same `status`: wait only while it is `'loading'` — that
 * status means "no decision yet", so an auth request in flight
 * (`state.loading`) keeps the decided status and does not unmount a
 * Login/Register page mid-request.
 * Use the framework's shared route guard when available. For React Router,
 * `AuthGuard` from `@molecule/app-ui-react` wraps protected routes with
 * `<Route element={<AuthGuard />}>`. It restores lazily, waits only while
 * `status === 'loading'`, and redirects only on `'unauthenticated'`.
 * `'unavailable'` retains a session candidate and must not redirect to login.
 * Do not replace this guard with `!isAuthenticated` or
 * `status !== 'authenticated'`, or poll the session before painting the form.
 * `validateSession()` is the background re-check that produces the last two: call
 * it after the first render. A 401, 403, or configured rejection clears the token
 * (`'unauthenticated'`). By default a network failure, a 5xx, or a 404 from a wrong `currentUserEndpoint`
 * KEEPS the token and the user (`'unavailable'`, retryable; the 404 error names
 * `currentUserEndpoint`). Do not build a
 * `validating`/`unavailable` flag beside the client: a second module-level state
 * plus its own listener set is a second session store, and it drifts from the
 * client's.
 *
 * **A server rejection ends a session.** The default codes are 401 and 403. Configure
 * additional codes for the current-user endpoint with `currentUserRejectionStatuses`.
 * Explicit sign-out and an application restore predicate can also end the local session.
 * Every server-failure path that clears the stored session (`validateSession`, the cookie restore, the initial
 * refresh, the background refresh timer) keys on the server REJECTING the
 * credential. An aborted request, a dropped connection, or a 5xx arrives with no
 * HTTP status (or `status: 0` from `@molecule/app-http`) and says nothing about the
 * session: the token and user are kept and the state becomes `'unavailable'` so a
 * later load or retry can restore it. An app's own code must use the same test —
 * `isAuthFailure(err)` from `@molecule/app-http` (401/403 only) — never
 * `err.status < 500`, which is true for an aborted navigation request and signs the
 * user out on a route change.
 *
 * **A rejected call keeps the API's error body.** Every non-ok response rejects
 * the promise with an {@link I18nError} whose `i18nKey` is the server's
 * `errorKey` (or `auth.error.requestFailed`) — and the thrown error carries the
 * HTTP `status` and the parsed response `body` (see {@link AuthError}). The
 * whole parsed body is preserved, nested maps and arrays included, not just the
 * `error`/`message` the message is built from, so a login form can render the
 * API's own validation payload (`{ errors: { credentials: ['is invalid'] } }`)
 * instead of re-implementing the call. A body that is not JSON arrives as `{}`;
 * the key, message, fallback and rejection are unchanged. That same rejection also
 * satisfies `err instanceof HttpError` and `isHttpError(err)` from `@molecule/app-http`, with
 * `data` and `response.data` matching `body`, so direct payload readers (`err.data ?? err`)
 * and app-http error readers work without changing the
 * `I18nError` contract.
 *
 * **`autoRefresh` does nothing without a refresh token.** The client schedules a refresh only when `refresh()` could actually
 * succeed, i.e. when a refresh token is stored. An API that issues none (the
 * `@molecule/api-resource-user` model: login/register return `{ accessToken,
 * user }` and the durable session is an httpOnly cookie the SERVER refreshes)
 * therefore schedules nothing: the session stays until the API answers 401
 * (`validateSession()` clears it) or the user logs out. `autoRefresh: true`
 * against such an API is harmless but pointless — leave it `false`.
 *
 * **Seeding a session from an exchange the app runs itself: `setSession()`.** When an OAuth
 * redirect or the app's own sign-in endpoint has already issued the token and returned the
 * user, `setSession({ accessToken, user })` stores both and flips the client to
 * `authenticated` in one update, so every hook reading the shared client is signed in at once
 * (a form's own sign-in code wrote the token and the user with `setAccessToken`/`setUser`,
 * which change their field only — the UI stays signed out and the browser assertions that
 * expect it time out). `setAccessToken()` and `setUser()` are field setters, not a
 * sign-in: neither establishes an authenticated session. On a signed-in client,
 * `setUser(null)` instead ends the local session and clears its stored credentials.
 *
 * **A custom user profile is typed once and used everywhere: `AuthClientConfig<MyUser>`,
 * `createJWTAuthClient<MyUser>` and `useAuth<MyUser>()`.** The config's generic makes
 * `mapAuthResponse` return `AuthResult<MyUser>`, so a mapper that omits a required custom
 * field fails at the factory call instead of shipping a signed-in page whose navbar reads
 * `undefined` — a mapper that keeps `id`/`name`/`avatar` but drops `username` leaves the
 * signed-in controls unrendered although login succeeded. The
 * wire user carries the base fields too, `id` included — spread it, do not rebuild it
 * field by field, so TypeScript checks the profile your mapper returns.
 *
 * ```typescript
 * import type { AuthClientConfig, UserProfile } from '@molecule/app-auth'
 * import { createJWTAuthClient } from '@molecule/app-auth'
 *
 * interface MyUser extends UserProfile {
 *   username: string
 *   image: string
 * }
 *
 * const config: AuthClientConfig<MyUser> = {
 *   mapAuthResponse: (data) => {
 *     // The wire is the app's profile plus the bearer; `id` is the server's.
 *     const { user: wire } = data as { user: { token: string } & MyUser }
 *     // The bearer stays OUT of the profile: the client caches `user` in Web
 *     // Storage, where a token copy is readable by any script on the origin.
 *     const { token, ...profile } = wire
 *     return { accessToken: token, user: profile }
 *   },
 * }
 *
 * const client = createJWTAuthClient<MyUser>(config)
 * // React: `useAuth<MyUser>()` reads the same profile.
 * ```
 *
 * That `id` is the API's account identifier. Do not derive one from a display field
 * (`id: wire.username`) to borrow `UserProfile` for an API that has no id: the field
 * changes, the fabricated id changes with it, and the value then reaches storage,
 * `getUser()` and every page as if the server had said it.
 *
 * A profile does not have to extend `UserProfile` and does not need an `id`: the client
 * stores and patches the object it is given and reads no field of it. Name the API's own
 * shape, pass it to the factory and the config, and have the mapper return it complete —
 * every configuration adapter is typed by the same `T` (`mapAuthResponse`, the
 * `profileEndpoint`/`profileUpdateMethod`/`profileRequestBody` write transport,
 * `shouldRestoreUser`, and `setSession`):
 *
 * ```typescript
 * import type { AuthClientConfig } from '@molecule/app-auth'
 * import { createJWTAuthClient } from '@molecule/app-auth'
 *
 * interface SessionUser {
 *   username: string
 *   email: string
 *   bio: string
 *   image: string
 * }
 *
 * const config: AuthClientConfig<SessionUser> = {
 *   mapAuthResponse: (data) => {
 *     const { user: wire } = data as { user: { token: string } & SessionUser }
 *     // The bearer stays OUT of the profile: the client caches `user` in Web
 *     // Storage, where a token copy is readable by any script on the origin.
 *     const { token, ...profile } = wire
 *     return { accessToken: token, user: profile }
 *   },
 *   profileEndpoint: (user) => '/people/' + encodeURIComponent(user.username),
 * }
 *
 * const client = createJWTAuthClient<SessionUser>(config)
 * // `client.getUser()` has `bio`/`image`; there is no `id` to fabricate.
 * ```
 *
 * The profile is named at the factory, never inferred from the mapper: an untyped
 * `createJWTAuthClient({ mapAuthResponse })` stays `UserProfile`, whose required
 * `id: string` is the default configuration's contract. An array, a function or a
 * `Date` is not a profile the client can persist — see `AuthProfileShape`.
 *
 * A profile field can change during a profile save — a handle, or a username an app
 * once derived an `id` from. It is not an immutable session identifier:
 * `getSessionRevision()` tracks session ownership independently of profile fields,
 * remains unchanged for profile updates and same-session refreshes, and changes when
 * a session is replaced or ended. Compare revisions only within one client. React's
 * `useProfileForm` uses this capability by default.
 *
 * **A profile-update transport that is not `PATCH` with bare JSON is a CONFIG field, not a
 * hand-written client.** `updateProfile()` sends to `profileEndpoint` with `PATCH` and the
 * `Partial<T>` as the body by default; an API whose profile route is the standard
 * `PUT /api/user` reading `{ user: … }` needs only the request fields:
 *
 * ```typescript
 * const client = createJWTAuthClient({
 *   profileEndpoint: '/api/user',
 *   profileUpdateMethod: 'PUT',
 *   profileRequestBody: (data) => ({ user: data }),
 * })
 * ```
 *
 * The profile write route is independent of `currentUserEndpoint` (which is a GET).
 * Configure all request fields for the API you own; changing the method/body does
 * not change the endpoint. A resource with an account-id route uses the same config:
 *
 * ```typescript
 * const client = createJWTAuthClient({
 *   currentUserEndpoint: '/accounts/current',
 *   profileEndpoint: (user) => `/accounts/${encodeURIComponent(user.id)}`,
 * })
 * ```
 *
 * The resolver receives the signed-in user before applying the submitted patch.
 * It requires a loaded user and never derives a write URL from the GET endpoint.
 *
 * That adapts the REQUEST only. Response mapping (`mapAuthResponse`), token and user storage,
 * subscriber notifications and the reload restore are the client's existing behavior — replacing
 * the client to change a method or an envelope also replaces the lifecycle that keeps a session
 * coherent, and hand-written adapters have had to repair those callbacks repeatedly.
 * A pending profile response is published only to the session that sent it:
 * signing out or explicitly adopting/signing in another session prevents the old
 * response from changing the active user's stored profile. The answer is applied onto the
 * stored profile field by field: a field it carries replaces the stored value (`null` clears
 * it) and one it leaves out — or that `mapAuthResponse` leaves `undefined` — is kept, so a
 * field the API clears by leaving it out must reach the client as `null`, answered by the API
 * or mapped by `mapAuthResponse`.
 *
 * **A background verification that returns an unchanged user changes nothing.** When
 * `validateSession()` (or a reload's restore) answers with the same profile data the client
 * already holds, the client keeps the SAME user object and does not notify subscribers — so an
 * effect seeded from `user` does not re-run, and a form it fills keeps what has been typed.
 * In React, `useProfileForm` from `@molecule/app-react` also preserves dirty
 * fields when a background read contains changed user data, and owns partial
 * submission, the saved baseline and cache propagation. Use that composition
 * for editable account forms instead of resetting every field on `user` changes.
 *
 * **A token another tool reads at its own key is a CONFIG field, not a mirror.**
 * An e2e suite or host page that expects `localStorage.getItem('app.jwt')` is
 * satisfied by `tokenKey: 'app.jwt'` — in a browser the client's
 * storage default is already `createBrowserStorageAdapter()`, so with an explicit
 * `'memory'` store you must also pass
 * `storage: createBrowserStorageAdapter()`. Writing the token into that key from a
 * subscription beside the client is a second store. In React, `useAuth()` from
 * `@molecule/app-react` returns the client's `state` (with `status`), `user` and
 * `isAuthenticated`; the token is `useAuthClient().getAccessToken()`.
 *
 * **A store that registers its own gate must exempt the restore's own request.**
 * This client restores with `fetch`, so the gate registered over it never holds
 * the restore. A store that restores THROUGH the bonded HTTP client and
 * registers that restore as the gate (`setAuthGate(() => store.whenSettled())`)
 * waits on itself unless the restore's request passes `skipAuthGate: true` —
 * otherwise the gate holds the very request it is waiting for, and every
 * request it holds stalls until the gate times out. See
 * `RequestConfig.skipAuthGate` in `@molecule/app-http`.
 *
 * @remarks
 * **Synchronous getters for application integrations.** Read the shared client
 * synchronously when an integration needs the raw token, auth state and current user.
 * These reads create no second store: `getAccessToken()`
 * returns the token, `getState().status` includes `unavailable`, and `getUser()` reads
 * the mapped profile. The configured `tokenKey` also applies to these getters.
 * Keep an integration's response shape local; do not persist another token or user.
 * If that API's current-user GET rejects a credential with HTTP 400, set
 * `currentUserRejectionStatuses: [400]` on the same client. Its normal initialization
 * and background validation clear the exact storage key and notify the framework.
 *
 * ```typescript
 * import { getClient } from '@molecule/app-auth'
 * const readSession = () => {
 *   const client = getClient()
 *   return {
 *     status: client.getState().status,
 *     user: client.getUser(),
 *     accessToken: client.getAccessToken(),
 *   }
 * }
 * ```
 *
 * - **An API with its own auth envelope keeps this client.** When login,
 *   registration and profile writes share a wrapper, set `requestEnvelope: 'member'`
 *   once: all three send `{ member: values }`. This avoids a profile save silently
 *   sending bare fields when only the login/register mapper was configured.
 *   Explicit `mapRequestBody` and `profileRequestBody` still override individual
 *   operations when their wire contracts differ. `mapRequestBody` wraps the
 *   login/register payload (`(payload) => ({ user: payload })`), `mapAuthResponse` reads the
 *   token and user out of the answer — keeping the wire bearer OUT of the profile,
 *   because the client caches `user` in Web Storage (see the mapper example below) —
 *   and `authScheme: 'Token'` sends `Authorization: Token <jwt>`. `mapAuthResponse` is the
 *   ONE user-shape adapter: the client applies it to every answer that carries a user (login,
 *   register, `validateSession()`, the cookie restore, a token refresh, `updateProfile()`), so
 *   the adapted profile survives a reload instead of being replaced by the raw wire user.
 *   `mapAuthResponse` only maps requests the auth client makes. An unrelated HTTP
 *   mutation bypasses it: save with `client.updateProfile(patch)`, or pass the
 *   app's canonical saved row to `client.setUser(savedUser)` before navigation.
 *   These request/response adapters are fields of the
 *   `AuthClientConfig` the client is CONSTRUCTED with
 *   (`setClient(createJWTAuthClient({ authScheme: 'Token', … }))` in the auth bond), not
 *   properties of a client that already exists. Do not hand-write an auth client for a spec
 *   like this one. **Registration fields the base payload lacks (`username`, …) are the
 *   factory's second generic** — `createJWTAuthClient<UserProfile, { username: string }>(…)` —
 *   so `register({ username, email, password })` type-checks and the body goes out as
 *   `{ user: { username, email, password } }`. Do not pass them as `name`/`metadata` or
 *   cast the payload.
 * - **Endpoint defaults must match your API's real routes** (`/auth/login`,
 *   `/auth/register`, `/auth/refresh`, `/users/logout`, `/users/me`, …).
 *   Align them via `createJWTAuthClient({ baseURL, ...endpoints })` — never by
 *   hand-editing fetch calls in components.
 * - Client-side auth state is UX only — the server enforces authorization on
 *   every request; hiding a screen is not protection.
 *
 * The mapper for such an envelope, with the wire token kept out of the cached
 * profile (`d` is the parsed answer):
 *
 * ```typescript
 * (d) => {
 *   const { token, ...user } = d.user
 *   return { accessToken: token, user }
 * }
 * ```
 *
 * @example
 * ```typescript
 * import {
 *   createJWTAuthClient,
 *   getUser,
 *   isAuthenticated,
 *   login,
 *   logout,
 *   setClient,
 * } from '@molecule/app-auth'
 *
 * const client = createJWTAuthClient({ baseURL: '/api' })
 * setClient(client)
 * await client.initialize() // restores stored session (or cookie via GET /users/me)
 *
 * await login({ email: 'ada@example.com', password: 'correct-horse-battery-staple' })
 * if (isAuthenticated()) console.log(getUser()?.email)
 *
 * // Always await logout() before navigating so server revocation and local clear settle first.
 * await logout()
 * ```
 *
 * An API that wraps login, registration and profile writes uses one
 * `requestEnvelope`. Type extra registration fields with the factory's second
 * generic: `{ user: { username, email, password } }` goes out as-is. Configure
 * the profile route too; an account without `id` cannot use the default id-based route.
 * `updateProfile` publishes its saved profile before resolving. A custom save
 * uses `setUser(savedUser)`; calling `setUser(null)` afterwards signs out instead
 * of refreshing the profile. Use `logout()` only for an intentional sign-out.
 *
 * ```typescript
 * import { createJWTAuthClient } from '@molecule/app-auth'
 *
 * // This account API's user has no `id`. Name the shape the wire actually sends; the
 * // client reads no field of it, so nothing has to be invented for a base profile.
 * interface AccountProfile {
 *   username: string
 *   email: string
 *   bio: string
 *   image: string
 * }
 *
 * const accountAuth = createJWTAuthClient<AccountProfile, { username: string }>({
 *   baseURL: '/api',
 *   authScheme: 'Token',
 *   currentUserEndpoint: '/user',
 *   profileEndpoint: '/user',
 *   profileUpdateMethod: 'PUT',
 *   requestEnvelope: 'user',
 *   mapAuthResponse: (data) => {
 *     const { user: wire } = data as { user: { token: string } & AccountProfile }
 *     // Keep every wire field; the bearer stays out of the cached profile.
 *     const { token, ...profile } = wire
 *     return { accessToken: token, user: profile }
 *   },
 * })
 *
 * await accountAuth.register({ username: 'alice', email: 'alice@example.com', password: 's3cret' })
 * ```
 *
 * @e2e
 * Integration checklist — drive the real UI (live preview, no mocks), adapt
 * each item to this app's actual screens/flows, and check every box off one
 * by one. A box you can't check is an integration bug to fix — not a skip:
 * - [ ] Logging in with VALID credentials on the real login screen resolves
 *   `login()` and flips AuthState to `authenticated: true` with `getUser()`
 *   returning the actual UserProfile — the UI shows that user's own `email` /
 *   `name` / `avatar`, never a placeholder or a different account.
 * - [ ] A WRONG password shows a visible error (AuthState `error` is set and
 *   the promise rejects) and establishes NO session: `isAuthenticated()` stays
 *   false and no protected screen becomes reachable.
 * - [ ] Registering through the sign-up form calls `register()`, creates the
 *   account, and lands authenticated (`authenticated: true`, `user` populated)
 *   on the app's post-signup screen — not back on the login form. If the flow
 *   shows an email-verification / "check your inbox" step, it must be genuinely
 *   backed (this client's `register()` returns an authenticated session
 *   directly and exposes no verify method) — never a dead screen the auth
 *   contract cannot advance past.
 * - [ ] Logout calls `logout()` and clears the session (`authenticated: false`,
 *   `user: null`, tokens cleared); afterward every protected screen redirects
 *   back to login.
 * - [ ] Visiting a protected route while logged OUT redirects to login (the
 *   guard redirects only on `status === 'unauthenticated'`, after the initial
 *   `'loading'` decision), and after authenticating you land back on
 *   the originally-requested screen rather than a generic home.
 * - [ ] The session survives a FULL page reload: after login, hard-reload → you
 *   stay signed in (the profile/sign-out UI a signed-in visitor sees is still
 *   there), and you are NOT bounced to login. Which route does it is the app's
 *   `AuthClientConfig.storage`: in a browser the client defaults to
 *   `createBrowserStorageAdapter()`, which keeps the token there; an httpOnly
 *   session cookie is restored by `initialize()` through `currentUserEndpoint`
 *   (default `/users/me`). If the app sets `storage: 'memory'` explicitly against
 *   an API that sets no cookie, this box cannot be checked, and the fix is the
 *   config, not a token store written beside the client.
 * - [ ] Password reset round-trips: `requestPasswordReset({ email })` then
 *   `confirmPasswordReset({ token, password })` with the emailed token, after
 *   which `login()` with the NEW password succeeds and the OLD password no
 *   longer works.
 * - [ ] Authorization holds: a signed-in user only ever reads/edits their OWN
 *   record (`getUser()` is the caller's profile, never another user's); the
 *   token's storage is the deliberate choice `AuthClientConfig.storage` names —
 *   if it is Web Storage (the scaffold default, which a reload requires when the
 *   API sets no cookie), say so in the app's own words rather than leaving a
 *   second, undocumented store beside it; and an expired/invalid token fails
 *   closed — the app re-authenticates (`refresh()` or `logout()`), never
 *   silently serving another user's data.
 *
 * @module
 */

export * from './browser-storage.js'
export * from './client.js'
export * from './provider.js'
export * from './token.js'
export * from './types.js'
export * from './utilities.js'
