/**
 * The `user` resource types, schema, and definition.
 *
 * **Operation map** (no `createUser`/`findUserByEmail`): `createAccount`, `provisionUser`
 * (`ProvisionUserProps`), `signIn`, `getPublicProfiles` (full list in `Operation Map`).
 *
 * **This package owns TWO tables, joined by the user's own id:**
 * - `users` ({@link Props}): `id`, `username`, `name`, `email`, `emailVerified`, `avatar`,
 *   `bio`, `twoFactorEnabled`, `oauth*`, `plan*`. **There is no password column here.**
 * - `usersSecrets` ({@link SecretProps}): `passwordHash`, `passwordResetToken`,
 *   `passwordResetTokenAt`, `twoFactorSecret`, `pendingTwoFactorSecret`, `lastTwoFactorTimeStep`.
 *
 * **`usersSecrets.id` IS the user's id (the value of `users.id`, never a fresh uuid).** No FK
 * enforces it: a row under another id is never found, so login fails while `GET /api/users/me`
 * answers 200.
 *
 * **Server provisioning/seeding uses `provisionUser`, never hand-written rows.**
 * `provisionUser({ name, tableName }, { props, password?, completeId? })` validates `props` once
 * (default `propsSchema`, requiring `username` or `email`), writes `users` and same-id
 * `usersSecrets` atomically where supported, and returns one of five states (no device/JWT/session):
 * `{ status: 'created' | 'completed' | 'existing', id, props, hasPassword }`,
 * `{ status: 'partial', reason: 'credentialsFailed', errorKey, error, id, recovery: { id, passwordRequired } }`
 * (on non-transactional stores like D1; finish with `completeId: id`, because
 * a retry without `completeId` answers `existing` and repairs nothing), or
 * `{ status: 'failed', reason, errorKey, error, id? }`. Omit `password` for a login-disabled author.
 * Idempotent by `username`/`email`; never overwrites existing credentials. **TRUSTED SERVER CALLERS ONLY:**
 * never mount on a public endpoint.
 *
 * **Your own sign-up and sign-in routes call
 * `createAccount({ username, email, password }, { req, res })` and {@link signIn}:** each
 * resolves to `{ ok, user, token }` (`token` is the session).
 * Never call `sign()`, `hash()` or `compare()` for accounts yourself.
 *
 * HTTP path: `handlers.create`, `handlers.logIn`, `handlers.updatePassword`. One secret:
 * `findById('usersSecrets', userId)`.
 *
 * **Token API (`Authorization: Token <jwt>`)? CONFIGURATION,
 * never a credentials table of your own** (`usersSecrets.passwordHash` is the store): set
 * `AUTH_SCHEME=Token` (or `verifyMiddleware({ scheme: 'Token' })`): every route accepts it,
 * `logIn`/`create` return `accessToken`, `GET /users/me` echoes it, and a password change
 * revokes every OTHER device but keeps the caller's own session.
 *
 * **`handlers.*` return `{ statusCode, headers?, body }` and never write to `res`** (not
 * `res.json`/`res.send`/`res.end`). Mounted routes apply it (`createRequestHandler`); calling a
 * handler directly requires applying it yourself:
 *
 * ```typescript
 * const { statusCode, headers, body } = await handlers.logIn(resource)(req, res)
 * if (headers) res.set(headers)
 * res.status(statusCode).send(body)
 * ```
 *
 * Monkey-patching `res.json` intercepts nothing and leaves the request unanswered (it hangs).
 *
 * **Table setup:** `src/__setup__/users.sql` + `src/__setup__/usersSecrets.sql`; an mlcl-scaffolded API replays `__setup__/*.sql` on migrate.
 *
 * ## HTTP Routes & Query Parameters
 *
 * Declarative routes in `routes` (mounted under `/api` as `/api/users/...` in scaffolded apps):
 *
 * - `POST /users` (public, rate-limited): flat body `{ email, password, username?, name?, deviceName? }`. Responds `201` with `{ props, accessToken, user }`.
 * - `POST /users/log-in` (public, rate-limited): flat body `{ username?, email?, password, twoFactorToken?, deviceName? }`. Responds `200` with `{ props, accessToken, user }`, `206` with `{ twoFactorRequired: true }`, or `403` on bad credentials.
 * - `POST /users/logout` (auth): revokes current device and clears auth cookies. Responds `200` with `{ success: true }`.
 * - `GET /users/me` (auth): session restore (mounted before `/users/:id`). Responds `200` with `{ props, user, plan?, twoFactorEnabled?, hasPendingTwoFactor?, accessToken? }` (`accessToken` only for header auth; `401` when signed out).
 * - `GET /users/:id` (authSelf): responds `200` with `{ props, plan?, twoFactorEnabled?, hasPendingTwoFactor? }`.
 * - `PATCH /users/:id` (authSelf, rate-limited on email change): flat body `{ username?, name?, email?, bio?, avatar?, currentPassword? }` (`currentPassword` required to change/clear `email` on password accounts). Responds `200` with `{ props }`.
 * - `DELETE /users/:id` (authSelf): optional body `{ currentPassword?, twoFactorToken? }`. Responds `200` with `{ props: { id } }`.
 * - `PATCH /users/:id/password` (authSelf, rate-limited): body `{ newPassword, currentPassword? }`. Responds `200` with `{ success: true }`.
 * - Optional email routes (`emails`): `POST /users/forgot-password` (body `{ email }` -> `200 { success: true }`, `501` without email provider) and `POST /users/reset-password` (body `{ token, password }` -> `200 { success: true }`).
 * - Optional OAuth routes (`oauth`): `GET /users/oauth/:provider` (optional query `?redirect_to=/same-origin-path` -> `302` redirect) and `POST /users/log-in/oauth` (body `{ code, state?, server?, deviceName? }` -> `200 { props }`).
 * - Optional 2FA route (`two-factor`): `POST /users/:id/verify-two-factor` (authSelf; setup/enable/disable/regenerate -> `200 { ...urls, secret }` | `{ twoFactorEnabled, recoveryCodes? }` | `{ recoveryCodes }`).
 * - Optional payment routes (`payments`): `PATCH /users/:id/plan` (authSelf, body `{ planKey, quantity? }` -> `200 { props }` or `201 { checkoutUrl }`), `GET`/`POST /users/:id/verify-payment/:provider` (authSelf, query/body `subscriptionId` or query `subscription_id`/`token` -> `200 { props }`), `POST /users/:id/billing-portal/:provider` (authSelf, optional body `{ returnPath }` -> `200 { id, url }`), `POST /users/payment-notification/:provider` (webhook authenticity guard -> `200 "OK"`).
 *
 * **Public profiles for a list (`getPublicProfiles`):** call
 * `getPublicProfiles(ids, { tableName? })` once per page (defaults to `{ tableName: 'users' }`).
 * Returns `Promise<Map<string, PublicProfile>>` keyed by canonical user `id`, where each value
 * has the exact shape `{ id, username, name, bio, avatar }` (`string | null` for optional
 * fields; never `email`, `plan*`, `oauth*`, or secrets). Deduplicates repeated ids in one
 * database query, omits missing users, does no I/O for an empty array, and does not cache
 * between calls. Importing this package also registers `getPublicProfiles` in the shared
 * profile slot so sibling resources (`articles`, `comments`) hydrate public author objects
 * automatically. Never serialize a full `users` row beside public content.
 *
 * **Generated full-stack apps:** mlcl derives the app-auth composition root from this API contract; keep that bond and use its shared HTTP client.
 * Header-only mounts discard a session inherited from a cookie-enabled mount before
 * verifying the header, including when that header is invalid or its device was revoked.
 *
 * **Adapt envelopes with `createRequestHandler(handler, options)` from
 * `@molecule/api-resource` 1.1 or newer.** Keep `handlers.create(resource)` and
 * `handlers.logIn(resource)` as the handler. `mapRequest: (req) =>
 * ({ body: req.body?.account })` unwraps this API's account envelope before the
 * existing validation runs. `mapResponse` can return `{ ...result, body }`
 * for a successful result; preserve errors, the 206 two-factor response and
 * session headers. Both mappings may be async. Read that package's adapter
 * example for the full wiring, including early validation responses. Keep
 * route rate limits and authorization around the configured wrapper.
 *
 * **Keep the login endpoint and request adapter together.** An adapted signup route
 * does not change the generated login route. If the app sends an envelope, its
 * `loginEndpoint` must name the route that unwraps that same envelope and formats
 * its response. The native `handlers.logIn` reads flat credentials; an unadapted
 * nested credential body answers 400 `user.error.credentialsNested` before any
 * account lookup, with the envelope and adapter repair. It never means that the
 * registered account has the wrong password. Keep both routes on these shared
 * handlers so they use the same credential store.
 *
 * **Re-shaping a success answer (for example, an envelope like `{ user: { ..., token } }`)? Read the token from
 * `result.body.accessToken` (it is in the BODY).** The `Authorization` response header carries
 * the same token prefixed with the mount's scheme (`Bearer <token>`), so it is not the raw value
 * a client sends back. Type the result from the handler (do not cast `body` to `unknown`, which
 * hides the success branch) and narrow on the body's own keys:
 *
 * ```typescript
 * const result = await handlers.logIn(resource)(req, res)
 * if (!('accessToken' in result.body)) {
 *   // 400/403/500 `{ error, errorKey }`, or 206 `{ twoFactorRequired: true }`: send as built.
 *   res.status(result.statusCode).send(result.body)
 *   return
 * }
 * // `props` and `user` are the SAFE columns (secret columns stripped); accessToken is the token.
 * const { props, accessToken } = result.body
 * res.status(200).json({ user: { ...props, token: accessToken } })
 * ```
 *
 * **Constructing a handler: `schema` is optional.** Every factory accepts
 * `{ name, tableName, schema? }`. `schema` is a Zod object (anything exposing `safeParse`)
 * and only `handlers.create` / `handlers.logInOAuth` use it; both default to this package's
 * `propsSchema`. `handlers.update` validates with its own update schema; login and the
 * read/write handlers never validate props. The smallest correct wiring, with every import
 * spelled out:
 *
 * ```typescript
 * import { createRequestHandler } from '@molecule/api-resource'
 * import { createResource, handlers } from '@molecule/api-resource-user'
 *
 * // Omit `schema`: create() validates new users with this package's propsSchema.
 * const signUpRoute = createRequestHandler(handlers.create({ name: 'User', tableName: 'users' }))
 * const signInRoute = createRequestHandler(handlers.logIn({ name: 'User', tableName: 'users' }))
 *
 * // A constrained schema, when the app restricts oauthServer / planKey.
 * const users = createResource({ oauthServers: ['google', 'github'] as const })
 * const signUpConstrained = createRequestHandler(handlers.create(users))
 * ```
 *
 * `schema: {}` (or any object without `safeParse`) is NOT a schema: the first request
 * answers 400 `resource.error.unknownError` with
 * `TypeError: schema.safeParse is not a function`, and no row is written. Omit `schema`
 * instead of stubbing it.
 *
 * **Issuing a session yourself (the sequence is device, then session: two calls, and the first
 * RETURNS the id):** the middleware accepts both `Authorization: Bearer <jwt>` and
 * `Authorization: Token <jwt>`, but only for a token whose `deviceId` names
 * an ACTIVE row in `devices`; a JWT you `sign()` with an invented `deviceId` is answered 401 on
 * every route.
 *
 * ```typescript
 * import { get } from '@molecule/api-bond'
 * import { authorization } from '@molecule/api-resource-user'
 * import type { DeviceService } from '@molecule/api-resource-device'
 *
 * const deviceId = await get<DeviceService>('device')?.createOrUpdate(userId, deviceName)
 * const token = authorization.set(req, res, { userId, deviceId })
 * ```
 *
 * `get<DeviceService>('device')` is the typed accessor (never hand-type a
 * `get<{ createOrUpdate(): ... }>('device')` generic: a wrong one still compiles and leaves the
 * field you invented, `device.id`, `undefined`), and `createOrUpdate` RESOLVES TO THE DEVICE ID
 * STRING, not to a row. `set()` throws when `deviceId` is missing rather than mint a token every
 * later request answers 401.
 *
 * **Exact responses of the sign-up and sign-in handlers** (the body shapes the routes send;
 * a handler returns `{ statusCode, body }` and the mount applies it):
 * - `create` (`POST /api/users`, flat body `{ email, password, username?, name? }`; `username` is
 *   optional, trimmed and checked for uniqueness when provided): 201 `{ props, accessToken, user }`
 *   (`user` equals `props`, secret columns stripped); 400 `user.error.usernameInvalid` /
 *   `user.error.bodyNestedUnderUser` / `user.error.passwordRequired` /
 *   `user.error.passwordTooLong` / `user.error.passwordTooShort` / `user.error.emailInvalid` /
 *   `user.error.badRequest`, or `resource.error.unknownError` when props fail the schema;
 *   403 `user.error.usernameUnavailable` / `user.error.emailAlreadyRegistered`;
 *   500 `user.error.failedToHashPassword` / `user.error.failedToCreateSession`.
 * - `logIn` (`POST /api/users/log-in`): 200 `{ props, accessToken, user }`; 206
 *   `{ twoFactorRequired: true }`; 403 `user.error.invalidCredentials` /
 *   `user.error.invalidTwoFactorToken`; 500 `user.error.failedToCreateSession` /
 *   `user.error.twoFactorVerificationUnavailable` / `user.error.loginFailed`. Bad credentials
 *   are 403, not 401 or 422.
 *
 * **A JWT you sign yourself is NOT a session.** `verifyMiddleware` accepts a token only when
 * the bonded `@molecule/api-jwt` provider verifies it AND its `deviceId` names an ACTIVE row
 * in `devices`; anything else (another secret or algorithm, or an invented/placeholder
 * `deviceId`) resolves NO session, so every route that requires sign-in answers 401. The
 * middleware never answers a request itself: one with no usable credential continues without
 * `res.locals.session`, a public route serves it, and a protected route answers 401 in the
 * app's own error shape (`getUserId(res)` is `null`). Mint sessions with `authorization.set()` after
 * `device.createOrUpdate()` (the sequence above) and mount `verifyMiddleware` once in front of
 * the routes; never hand-roll auth middleware or a second token scheme.
 *
 * **Changing the EMAIL or the PASSWORD requires the CURRENT password (there is no opt-out).**
 * `handlers.update` (`PATCH /users/:id`) takes profile fields; when the body changes (or
 * clears) `email` on an account that has a password, the SAME flat body must also carry that
 * account's `currentPassword`. Missing gives 400 `user.error.currentPasswordRequired`; wrong gives 403
 * `user.error.currentPasswordIncorrect`. A real change resets `emailVerified` to `false`
 * server-side (the new address is unproven), and `emailVerified` is NEVER read from the body.
 * An OAuth-only account (no `passwordHash`) has no password to present, so its provider-backed
 * session is the credential. `handlers.updatePassword` (`PATCH /users/:id/password`) requires
 * `newPassword` (8 to 1024 characters) and, on a password account, `currentPassword` as well
 * (same 400/403 codes); it answers 200 `{ success: true }`, clears any outstanding reset token,
 * and revokes every OTHER device while the caller's own session keeps working.
 *
 * Do NOT work around either gate by storing, caching or replaying the user's password, by
 * sending an invented `currentPassword`, or by writing `email` around the handler with the
 * datastore: the password is the re-authentication factor that stops a hijacked session from
 * moving the account-recovery address. If a wire format (for example, a token-only
 * `PUT /user` endpoint) cannot collect the current password, that flow is simply unsupported as written:
 * have the client ask for it in a re-authentication step, or route sign-in and account
 * changes through the auth pages (`useAuth()`). There is no supported bypass to add.
 *
 * @remarks
 * ### Operation Map
 *
 * Use these exact server-side exports (there are no `createUser`, `findUserByEmail`,
 * or `createUserRouter` exports in this package):
 *
 * | Layer / Task | Import Path | Exact Exports & Key Types |
 * | --- | --- | --- |
 * | Public signup, login & session helpers (server routes) | `@molecule/api-resource-user` | `createAccount` (`CreateAccountInput`, `SessionContext` -> `AccountResult`), `signIn` (`SignInInput` -> `AccountResult`), `checkPassword`, `issueSession` |
 * | Trusted backend seeding / provisioning without a session (server-only, never public) | `@molecule/api-resource-user` | `provisionUser` (`HandlerResource`, `ProvisionUserInput`, `ProvisionUserProps`, `ProvisionUserResult`, `ProvisionUserFailureReason`) |
 * | Safe public profile hydration (server) | `@molecule/api-resource-user` | `getPublicProfiles` (`PublicProfile`: `{ id, username, name, bio, avatar }`) |
 * | Session middleware, token issuance & route authorizers (server) | `@molecule/api-resource-user` | `authorization` (`verifyMiddleware`, `VerifyMiddlewareOptions`, `set`, `setAsync`, `invalidateDeviceExistsCache`, `invalidateAllDeviceExistsCache`, `getAuthCookieName`, `getAuthCookieOptions`), `authorizers` (`auth`, `authSelf`, `rateLimitAuth`, `rateLimitTwoFactor`, `requireWebhookAuthenticity`) |
 * | Declarative HTTP handlers, resource definition & hooks (server) | `@molecule/api-resource-user` | `handlers` (`create`, `logIn`, `logout`, `readSelf`, `read`, `update`, `del`, `updatePassword`, `forgotPassword`, `resetPassword`, `oauthAuthorize`, `logInOAuth`, `verifyTwoFactor`, `updatePlan`, `verifyPayment`, `billingPortal`, `handlePaymentNotification`), `createResource`, `resource`, `createRequestHandlerMap`, `routes`, `configureUserResource` (`UserResourceHooks`) |
 * | Express route mounting helpers (server) | `@molecule/api-resource-user/mount.js` | `mountDefaultUserAuthRoutes`, `mountDefaultUserCrudRoutes`, `mountDefaultUserSecurityRoutes`, `mountDefaultUserBillingRoutes`, `mountDefaultUserOAuthLoginRoute`, `mountDefaultUserResetPasswordRoute`, `mountDefaultUserVerifyPaymentRoutes` |
 * | Schemas, types & limits (server) | `@molecule/api-resource-user` | `propsSchema` (`Props`), `secretPropsSchema` (`SecretProps`), `updatePropsSchema`, `sessionSchema` (`Session`), `MIN_PASSWORD_LENGTH`, `MAX_PASSWORD_LENGTH`, `MAX_BIO_LENGTH`, `MAX_AVATAR_LENGTH` |
 * | Browser / frontend auth calls | `@molecule/app-auth` / `@molecule/app-react` (`useAuth()`) | Bonded client auth hooks (`login`, `register`, `logout`, `refresh`); never import this `@molecule/api-*` package in browser code |
 *
 * ### Behavioral Guarantees
 *
 * - **Mounting and router wiring:** mount `verifyMiddleware(options?)` once ahead of
 *   API routes and attach declarative `routes` / `handlers` (wrapped with
 *   `createRequestHandler(handler, { mapRequest?, mapResponse? })` from
 *   `@molecule/api-resource`) or call `createAccount()` / `signIn()` in custom
 *   Express routes. `handlers.*` return `{ statusCode, headers?, body }` and never
 *   write directly to `res`.
 * - **Authentication and session schemes:** `verifyMiddleware` verifies the bonded
 *   `@molecule/api-jwt` token AND requires an active `devices` row (`deviceId` cached
 *   for 10 s; call `invalidateDeviceExistsCache()` on custom deletes). Default
 *   `Bearer` allows httpOnly cookies (`allowCookieSession: true`); custom schemes
 *   (`AUTH_SCHEME=Token` or `verifyMiddleware({ scheme: 'Token' })`) default to
 *   header-only (`allowCookieSession: false`) and strip inherited cookie sessions.
 *   Protected routes check `getUserId(res)` (`401` when absent) and `authSelf`
 *   routes restrict `:id` to the session user.
 * - **IDs, tables, and safe projection:** `users.id` and `usersSecrets.id` share the
 *   exact same user UUID. Use `provisionUser()` for trusted server seeds (never
 *   public endpoints). `Props` (`users`) contains safe client fields; `SecretProps`
 *   (`usersSecrets`) is never serialized. `getPublicProfiles(ids)` returns
 *   `Map<string, PublicProfile>` (`{ id, username, name, bio, avatar }` only).
 * - **Query params and request bodies:** core auth routes expect FLAT JSON bodies
 *   (nested `{ user: ... }` bodies return `400` `user.error.bodyNestedUnderUser` /
 *   `user.error.credentialsNested`). Optional OAuth login accepts `?redirect_to=`
 *   (same-origin path only); optional payment verification accepts `subscriptionId`
 *   / `subscription_id` / `token`.
 * - **Exact response shapes:**
 *   - `POST /users` returns `201` `{ props, accessToken, user }`.
 *   - `POST /users/log-in` returns `200` `{ props, accessToken, user }` or `206` `{ twoFactorRequired: true }`.
 *   - `GET /users/me` returns `200` `{ props, user, plan?, twoFactorEnabled?, hasPendingTwoFactor?, accessToken? }` (`accessToken` only for header auth).
 *   - `GET /users/:id` returns `200` `{ props, plan?, twoFactorEnabled?, hasPendingTwoFactor? }`; `PATCH /users/:id` returns `200` `{ props }`; `DELETE /users/:id` returns `200` `{ props: { id } }`; `POST /users/logout` and `PATCH /users/:id/password` return `200` `{ success: true }`.
 * - **HTTP error statuses and access policy:** `400` validation, nested body, invalid
 *   username, or missing `currentPassword` on email/password change; `401` missing or
 *   revoked session; `403` bad credentials (`logIn`), duplicate email/username
 *   (`create`), wrong `currentPassword`, or cross-user `:id` access; `404` missing
 *   resource/billing account; `501` unconfigured email provider on password reset.
 *   Changing email or password on a password account always requires `currentPassword`
 *   (and changing password revokes all other devices while keeping the caller's session).
 *
 * The user record is split across TWO schemas (pick the right one or you leak credentials):
 * - **{@link Props} (`propsSchema`)**: SAFE, client-facing fields (username, name, email,
 *   `emailVerified`, `twoFactorEnabled`, plan). This is what handlers return and what lives
 *   in the `users` table.
 * - **{@link SecretProps} (`secretPropsSchema`)**: SERVER-ONLY secrets: `passwordHash`, the
 *   TOTP `twoFactorSecret` (and its pending-setup value). Stored in the SEPARATE `usersSecrets`
 *   table (keyed by `id` = the user's id) and NEVER serialized to the client. Note the pair
 *   `twoFactorEnabled` (safe boolean, in `Props`) vs `twoFactorSecret` (secret, in `SecretProps`).
 *
 * When you extend the user, put a secret (token, hash, key, provider refresh token) in
 * `SecretProps`; put a display field in `Props`. **Never add a secret to `Props`, never
 * return a secrets-table value in a response or log, and never `res.json(userRow)` a raw DB
 * row**: return `Props`.
 *
 * **Idempotent seed provisioning (`provisionUser`) failure reasons:** when `status === 'failed'`,
 * switch on `reason` (`'identityRequired' | 'invalidUsername' | 'invalidPassword' | 'lookupFailed' | 'conflict' | 'invalidProps' | 'userNotCreated' | 'credentialsFailed' | 'completeTargetMissing' | 'completeIdentityMismatch' | 'completeNotOwned'`).
 * Supplied passwords follow the signup bounds (`8..1024` characters) and are hashed before any
 * write. When `completeId` finishes a `partial` result, credential writes use compare-and-swap
 * so a concurrent completion or password reset is never overwritten (reporting `'existing'` instead).
 *
 * Auth is ALREADY wired globally (the router's `verifyMiddleware` sets `res.locals.session`),
 * so a handler reads the current user with `getUserId(res)` and does NOT add per-route auth
 * middleware (see the `auth` skill). Scope every custom user query by the authenticated id.
 * The session cookie does not authenticate a write that another site started
 * (`Sec-Fetch-Site: same-site`/`cross-site`); an app whose frontend is on another origin lists
 * it in `APP_ORIGIN` (comma-separated) or `verifyMiddleware({ trustedOrigins })`.
 *
 * **A different wire format** (for example, a nested `{ user: { ... } }` envelope): the route handlers read a
 * FLAT body (`req.body.username`, `req.body.password`) and are not a wire-format adapter:
 * signup's nested `user` body is answered 400 `user.error.bodyNestedUnderUser`, and
 * login's nested credentials answer 400 `user.error.credentialsNested`. Unwrap the envelope
 * before calling a handler. A username keeps exactly what was
 * sent (letters, digits, `.`, `-`, `_`); anything else is answered 400
 * `user.error.usernameInvalid`, never rewritten.
 *
 * **A token-only JSON API:** the default Bearer scheme permits cookie sessions;
 * configuring a custom scheme (`AUTH_SCHEME=Token` or `verifyMiddleware({ scheme: 'Token' })`)
 * defaults to header-only authentication and does not write session cookies. Pass
 * `allowCookieSession: true` explicitly to use cookies with a custom scheme.
 * With cookie sessions enabled, the `token` cookie that login sets IS a session,
 * and `authorization.set()` writes it on every sign-in, so a client that keeps a cookie
 * jar (an HTTP test runner, `curl -b`) stays signed in on a request that sends no
 * `Authorization` header, and gets 200 on the step the suite calls "no auth". Mount
 * `verifyMiddleware({ allowCookieSession: false })` for an API whose clients send the
 * header: that ONE option turns the cookie off in BOTH directions (the middleware no
 * longer resolves a session from it or keeps one an earlier, laxer mount resolved, and
 * `set()` stops writing `token` / `sessionId` / `mol_auth`), so even the sign-in response
 * carries the `Authorization` header alone and the jar never fills. Set it on the mount in
 * front of the routes that sign users in (the scaffold's `api/src/App/router.ts`) and
 * check for a SECOND one: a request can pass several mounts (`api/src/server.ts`'s
 * `preApiRouter` runs before `App/router.ts` and covers all of `/api`), the last one it
 * passes sets the policy both halves read, and a laxer mount later in the chain cannot
 * re-admit the cookie. If the app mounts two, mount it once instead.
 *
 * **Custom `Token` scheme configuration (detail).** The scheme is configuration, not a second auth
 * layer: `AUTH_SCHEME=Token` in the API's env, or `verifyMiddleware({ scheme: 'Token',
 * allowCookieSession: false })` at the mount, makes every covered route accept
 * `Authorization: Token <jwt>` (`Bearer` stays accepted too) and labels the sign-in response
 * header with that scheme. The token is already in the body: `handlers.logIn` and
 * `handlers.create` return `{ props, accessToken, user }`, and `GET /users/me` adds
 * `accessToken` when the request authenticated with the header (never for a cookie-resolved
 * session: that token must stay unreadable to JavaScript).
 *
 * ```typescript
 * // Token-only API using the `Authorization: Token <jwt>` scheme.
 * router.use(verifyMiddleware({ scheme: 'Token', allowCookieSession: false }))
 * // POST /users and POST /users/log-in answer { props, accessToken, user };
 * // clients send `Authorization: Token <accessToken>` from then on.
 * ```
 *
 * The CLIENT labels its header the same way: `authScheme: 'Token'` is an option of the HTTP
 * client's CONSTRUCTOR (`createFetchClient({ baseURL, authScheme: 'Token' })`, or the axios
 * provider's `createAxiosClient`), never a property of `getClient()`'s result.
 *
 * **Revoking a session yourself:** the middleware caches "this device exists" for 10 s per
 * process, so a hand-written logout that deletes the `devices` row keeps authorizing that
 * token until the cache expires (a check right after logout still answers 200). Call
 * `invalidateDeviceExistsCache(deviceId)` (or `invalidateAllDeviceExistsCache()`) after the
 * delete; the built-in log-out route already does. A delete through the device service
 * (`get<DeviceService>('device')?.delete(deviceId)`) or its `DELETE /devices/:id` route evicts
 * the entry for you.
 *
 * On the CLIENT, use the bonded `@molecule/app-auth` client as the session store.
 * `AuthClientConfig.storage` selects persistence. A cookie API can use `storage:
 * 'memory'` and restore through the httpOnly cookie + `GET /users/me`. A header-only
 * API sets no session cookie; the browser client's default or an explicit
 * `createBrowserStorageAdapter()` retains its token across reloads. Keep that
 * choice in the shared auth configuration, rather than adding another token store.
 *
 * **Client-facing endpoints** (mounted under the app's `/api` prefix as `/api/users/...`).
 * The auth CLIENT (`useAuth()` providing `login` / `register` / `logout` / `refresh`) already wraps
 * login / signup / logout; do NOT hand-roll those against the raw routes. The rest have NO
 * client method; call them with raw `http.*`. Use these EXACT paths (a weak model guesses
 * `/api/auth/*` or `/api/user` singular, and neither exists):
 * - `POST   /api/users/forgot-password`: request a reset email (body `{ email }`); `POST
 *   /api/users/reset-password`: confirm with the emailed token (body `{ token, password }`).
 *   A scaffold mounts these two (`emailsRouter`) only with an email provider; mounted without
 *   one, forgot-password answers 501 `user.error.passwordResetUnavailable`
 * - `PATCH  /api/users/:id`: update profile fields (name, username, email, bio); NOT `PUT /api/user`
 * - `PATCH  /api/users/:id/password`: change password; `DELETE /api/users/:id`: delete account
 * - `PATCH  /api/users/:id/plan`: update the subscription plan (a paid plan with no
 *   existing subscription answers 201 `{ checkoutUrl }`; send the browser there). This and
 *   the two payment routes below come with a payments provider (`paymentsRouter`), and
 *   `POST /api/users/:id/verify-two-factor` with a two-factor provider (`twoFactorRouter`)
 * - `POST   /api/users/:id/verify-payment/:provider`: confirm a purchase server-side
 *   (body/query `subscriptionId`); the provider returns the buyer to the APP's
 *   `/plan-updated?provider=...&sessionId=...`, and THAT page calls this from the app
 *   origin so the session cookie applies. A hosted checkout must never redirect
 *   straight to this route on a separate API host: the top-level navigation carries
 *   no credentials, so it answers 401 and the paid plan is never granted.
 * - `POST   /api/users/:id/billing-portal/:provider`: open the provider's hosted
 *   billing portal (update card, invoices, cancel); responds `{ url }`, optional body
 *   `{ returnPath }` to come back to a specific app page. 404 `user.payment.noBillingAccount`
 *   when the user has no customer record yet
 * - `GET    /api/users/me`: the current user `{ props, user }` (session restore), 401 when signed
 *   out; `GET /api/users/:id`: read one
 * The full, authoritative route list is the `routes` export (see `routes.ts`).
 *
 * **Account deletion with comments.** If the application installs
 * `@molecule/api-resource-comment`, copy that package's `sql/<dialect>/user.sql` into
 * an app migration after the user and comment tables. For articles, also install
 * `article.sql` so deleting an author's account cleans up threads on every article
 * removed by a foreign-key cascade. MySQL 8.4 needs the additional
 * `user-article-cascade.sql` hook when the article author FK uses `ON DELETE CASCADE`.
 * See the comment package for supported dialects and custom resource keys.
 *
 * @example
 * ```ts
 * import { Router } from 'express'
 * import { createAccount, signIn } from '@molecule/api-resource-user'
 *
 * const router = Router()
 *
 * // Default routes (/api/users, /api/users/log-in, /api/users/me) handle standard auth.
 * // Custom routes call createAccount / signIn directly (resource defaults to `users`):
 * router.post('/signup', async (req, res) => {
 *   const account = await createAccount(req.body, { req, res })
 *   if (!account.ok) return res.status(account.statusCode).json({ error: account.message })
 *   res.status(201).json({ user: account.user, token: account.token })
 * })
 *
 * router.post('/login', async (req, res) => {
 *   const account = await signIn(req.body, { req, res })
 *   if (!account.ok) return res.status(account.statusCode).json({ error: account.message })
 *   res.status(200).json({ user: account.user, token: account.token })
 * })
 * ```
 *
 * @e2e
 * Integration checklist (drive the real UI against the live preview with no mocks,
 * adapt each item to this app's actual screens/flows, and check every box off one
 * by one; a box you can't check is an integration bug to fix, not a skip):
 * - [ ] A new user can sign up with email + password and lands authenticated (the
 *   UI reflects the signed-in user, e.g. their name/menu appears).
 * - [ ] Any flow that emails a link/code (signup verification, password reset)
 *   round-trips: the sandbox CAPTURES the message instead of sending. Read it
 *   with the `read_activity` tool (filter type 'email') and follow the link/code
 *   in its payload; never mock the flow or modify production code to expose it.
 * - [ ] Logging out and logging back in with the same credentials reaches the same
 *   account and its data.
 * - [ ] The session survives a full page reload through the configured shared client:
 *   a cookie API restores via the httpOnly cookie + `GET /users/me`; a header-only
 *   API uses its configured storage adapter.
 * - [ ] A wrong password shows a visible error and does NOT authenticate.
 * - [ ] Authenticated-only screens are unreachable when logged out (redirect to
 *   login or an explicit denial, never a blank page).
 * - [ ] A profile/account edit (e.g. display name) persists across a reload.
 *
 * @module
 */

export * from './accounts.js'
export * as authorization from './authorization.js'
export * as authorizers from './authorizers/index.js'
export * from './browser-guard.js'
export * as handlers from './handlers/index.js'
export * from './hooks.js'
export * from './i18n.js'
export * from './profiles.js'
export * from './provisioning.js'
export * from './requestHandlerMap.js'
export * from './resource.js'
export * from './routes.js'
export * from './schema.js'
export * from './secrets.js'
export * as types from './types.js'
export * as utilities from './utilities/index.js'
export {
  verifyUserTwoFactor,
  type VerifyUserTwoFactorInput,
  type VerifyUserTwoFactorOptions,
  type VerifyUserTwoFactorResult,
} from './utilities/verifyUserTwoFactor.js'
