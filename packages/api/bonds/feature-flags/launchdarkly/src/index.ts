/**
 * LaunchDarkly feature flags provider for molecule.dev.
 *
 * Talks to LaunchDarkly with the runtime's global `fetch` — no LaunchDarkly
 * SDK, zero external dependencies.
 *
 * - **`isEnabled()` and `evaluateForUser()` need only `LAUNCHDARKLY_SDK_KEY`**
 *   (the server-side SDK key of one environment). They are evaluated locally,
 *   with LaunchDarkly's own targeting and rollout algorithm, from the
 *   environment's flags held in memory — no request per check.
 * - **`getFlag()`, `getAllFlags()`, `setFlag()` and `deleteFlag()` call the
 *   REST API and need all three of `LAUNCHDARKLY_API_KEY`,
 *   `LAUNCHDARKLY_PROJECT_KEY` and `LAUNCHDARKLY_ENV_KEY`.** Without them they
 *   throw a tagged config-missing error (503, `config.notConfigured`) that
 *   names the missing variable; flag checks keep working.
 * - **Always pass the user's id**: `isEnabled(flag, { userId, attributes })`.
 *   `userId` is the LaunchDarkly context key, which individual targets and
 *   percentage rollouts are decided by.
 * - **`isEnabled()` is `true` only when the flag serves the boolean `true`.**
 *   An unknown flag, a flag that is off, and a flag that serves a string,
 *   number or JSON variation are all `false`.
 *
 * @see https://launchdarkly.com/docs/api/feature-flags/get-feature-flags
 *
 * @example
 * ```typescript
 * import { evaluateForUser, isEnabled, setFlag, setProvider } from '@molecule/api-feature-flags'
 * import { provider } from '@molecule/api-feature-flags-launchdarkly'
 *
 * // Wire the provider at startup. Secrets are read on each call, not here.
 * setProvider(provider)
 *
 * // Evaluated from the flags held in memory (LAUNCHDARKLY_SDK_KEY).
 * const enabled = await isEnabled('new-dashboard', {
 *   userId: 'user-123',
 *   attributes: { plan: 'pro' },
 * })
 *
 * // Every flag for one user, as booleans to send to the UI.
 * const flags = await evaluateForUser('user-123')
 * console.log(enabled, flags)
 *
 * // Management (LAUNCHDARKLY_API_KEY, LAUNCHDARKLY_PROJECT_KEY, LAUNCHDARKLY_ENV_KEY):
 * // on for 25% of the users whose plan is "pro", off for everyone else.
 * await setFlag({
 *   name: 'new-dashboard',
 *   enabled: true,
 *   rules: [{ attribute: 'plan', operator: 'eq', value: 'pro' }],
 *   percentage: 25,
 * })
 * ```
 *
 * @remarks
 * - **Flags are cached for 30 seconds** (`createProvider({ cacheTtlMs })`).
 *   The first check polls `GET /sdk/latest-all`; after the TTL the next check
 *   revalidates with `If-None-Match`, so an unchanged environment costs a 304.
 *   A change made in LaunchDarkly (dashboard, another instance) therefore
 *   reaches `isEnabled()` within the TTL. This process's own `setFlag()` /
 *   `deleteFlag()` make the next check poll again.
 * - **A failed refresh keeps answering from the last fetched flags** (logged
 *   as a warning and reported with `trackBondFailure`), as LaunchDarkly's own
 *   SDKs do. Only the FIRST load failing throws — `isEnabled()` rejects when
 *   LaunchDarkly has never been reached, it does not silently return `false`.
 * - **Checks are evaluated as one LaunchDarkly context of kind `user`**:
 *   `userId` is its `key`, `attributes` are its attributes (`key`, `kind` and
 *   `anonymous` are LaunchDarkly built-ins, so a rule on `key` reads the
 *   `userId`). Prerequisites, individual targets, rules, segments and
 *   percentage rollouts give the result LaunchDarkly's server-side SDKs give
 *   for that context. Rules about other context kinds (`organization`,
 *   `device`) and big segments never match.
 * - **A check with no `userId` is anonymous**: individual targets do not
 *   match, and a percentage rollout puts every such check in bucket 0, so
 *   they ALL get the rollout's first slice (usually `true`) instead of a
 *   percentage. Pass the signed-in user's id for anything user-facing.
 * - **LaunchDarkly never matches a rule on a missing attribute, negated or
 *   not.** `neq` and `notIn` are `false` for a context that lacks the
 *   attribute (the database provider treats that as a match), and a flag with
 *   rules is `false` for a check that passes no attributes.
 * - **`setFlag()` writes a BOOLEAN flag in the `LAUNCHDARKLY_ENV_KEY`
 *   environment**, creating it when the key is new (variations `true` /
 *   `false`, off serves `false`). `enabled` is the environment's targeting
 *   switch; `rules` become the clauses of ONE targeting rule (`eq` / `in` →
 *   `in`, `neq` / `notIn` → negated `in`, `gt` / `lt` → `greaterThan` /
 *   `lessThan`) and every context it does not match is served `false`;
 *   `percentage` becomes a rollout keyed on the context key. It REPLACES the
 *   environment's rules and default rule, and leaves individual targets and
 *   prerequisites set in LaunchDarkly alone. It throws on a multivariate or
 *   archived flag, and a rule value LaunchDarkly cannot compare (an object,
 *   `null`) is a `TypeError` before any request.
 * - **`getFlag()` / `getAllFlags()` report `enabled` as LaunchDarkly's
 *   targeting switch**, and include `rules` / `percentage` only when the
 *   environment's targeting has the shape `setFlag()` writes. Targeting built
 *   in LaunchDarkly with several rules, segments or other operators is still
 *   honored by `isEnabled()`, but has no `rules` here. A one-value `in` reads
 *   back as `eq`, a `percentage` of 100 as no percentage, and archived flags
 *   are not returned.
 * - **`deleteFlag()` deletes the flag in EVERY environment of the project**,
 *   not only `LAUNCHDARKLY_ENV_KEY`. An unknown flag throws a
 *   `LaunchDarklyApiError` with `status` 404.
 * - **`LAUNCHDARKLY_ENV_KEY` must be the environment `LAUNCHDARKLY_SDK_KEY`
 *   belongs to** — otherwise `setFlag()` changes one environment while
 *   `isEnabled()` reads another. An SDK key (`sdk-…`) cannot call the REST
 *   API and an API access token (`api-…`) cannot poll flags; neither is sent
 *   with a `Bearer` prefix.
 * - **Vendor failures surface as `LaunchDarklyApiError`** carrying `status`,
 *   `code` (`unauthorized`, `not_found`, `invalid_request`, `rate_limited`, …)
 *   and `body`. They are deliberately NOT tagged with `statusCode` /
 *   `errorKey`, so the API middleware returns its generic 500 instead of
 *   echoing LaunchDarkly's status. The REST API is rate limited (429): keep
 *   management calls on admin routes, never on a per-request path.
 * - **Other instances**: set `LAUNCHDARKLY_BASE_URL` for flag polling (a
 *   Relay Proxy, `https://sdk.launchdarkly.us`, `https://sdk.eu.launchdarkly.com`)
 *   and `LAUNCHDARKLY_API_BASE_URL` for the REST API
 *   (`https://app.launchdarkly.us`, `https://app.eu.launchdarkly.com`). Each
 *   request is aborted after 5 seconds (`createProvider({ requestTimeoutMs })`).
 *
 * @module
 */

export * from './browser-guard.js'
export * from './constants.js'
export * from './errors.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'
