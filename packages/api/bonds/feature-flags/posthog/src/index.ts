/**
 * PostHog feature flags provider for molecule.dev.
 *
 * Evaluates PostHog boolean and multivariate flags for a user, and reads and
 * writes flag definitions, over PostHog's REST API. Two different keys do the
 * two jobs: `POSTHOG_API_KEY` (the project API key, `phc_...`) evaluates flags
 * and is all `isEnabled()` / `evaluateForUser()` need, while `getFlag()`,
 * `getAllFlags()`, `setFlag()` and `deleteFlag()` also need
 * `POSTHOG_PERSONAL_API_KEY` (`phx_...`) and `POSTHOG_PROJECT_ID`. Always pass
 * the signed-in user's id as `context.userId`: a check without one is
 * evaluated for one shared `anonymous` user.
 *
 * @see https://posthog.com/docs/api/flags
 *
 * @example
 * ```typescript
 * import { isEnabled, setProvider } from '@molecule/api-feature-flags'
 * import { createProvider, provider } from '@molecule/api-feature-flags-posthog'
 *
 * // Wire the provider at startup (reads POSTHOG_API_KEY / POSTHOG_HOST lazily)
 * setProvider(provider)
 *
 * // Evaluate a flag for a user; attributes are sent as person properties
 * const enabled = await isEnabled('new-dashboard', {
 *   userId: 'user-123',
 *   attributes: { plan: 'pro' },
 * })
 *
 * // Variants and payloads of a multivariate flag
 * const flags = createProvider({ cacheTtlMs: 10_000 })
 * const checkout = await flags.evaluate('checkout-experiment', { userId: 'user-123' })
 * console.log(enabled, checkout.variant, checkout.payload)
 * ```
 *
 * @remarks
 * - **Zero dependencies — talks to PostHog's REST API with the runtime's global
 *   `fetch`.** Flags are evaluated with `POST <host>/flags/?v=2`; definitions go
 *   through `/api/projects/<project id>/feature_flags/`.
 * - **Configuration is lazy and env-driven.** Keys, project and host are read on
 *   EACH call, never at import time. A missing `POSTHOG_API_KEY` makes
 *   `isEnabled()` throw a tagged config-missing error (clean 503 /
 *   `config.notConfigured`) naming the key; the flag management methods do the
 *   same for `POSTHOG_PERSONAL_API_KEY` and `POSTHOG_PROJECT_ID`. Create the
 *   personal API key with the `feature_flag:read` and `feature_flag:write`
 *   scopes only.
 * - **Host and region.** The default host is PostHog Cloud US
 *   (`https://us.i.posthog.com`). EU projects MUST set
 *   `POSTHOG_HOST=https://eu.i.posthog.com`, and a self-hosted instance its own
 *   `https://` origin; `POSTHOG_BASE_URL` overrides both. On PostHog Cloud the
 *   management calls go to the region's app origin (`https://us.posthog.com` /
 *   `https://eu.posthog.com`), and a personal API key only works in the region
 *   it was created in. Redirects are refused, so give the final `https://` URL.
 * - **Evaluated flags are reused for 30 seconds per user.** Every check for the
 *   same `userId` and `attributes` inside that window shares one PostHog
 *   request (PostHog bills each `/flags` request). A flag changed in the
 *   PostHog app therefore shows up within 30 seconds; `setFlag()` and
 *   `deleteFlag()` clear this provider's cache at once. Change the window with
 *   `createProvider({ cacheTtlMs })`; `0` turns it off.
 * - **`context.attributes` are sent as person properties** and, for that
 *   request, override what PostHog has stored for the user. PostHog compares
 *   `eq` / `in` values as case-insensitive strings (`'Pro'` matches `'pro'`,
 *   `1` matches `'1'`).
 * - **A flag check can fail.** `isEnabled()` rejects when PostHog is
 *   unreachable or does not answer within 3 seconds (`timeoutMs`); catch it and
 *   fall back to the safe default where a flag check must never fail a request.
 *   An unknown flag is `false`, never an error.
 * - **Over quota means every flag is off.** When the organization is past its
 *   feature flag quota PostHog answers with no flags: checks return `false`
 *   without throwing, and the bond logs a warning and emits `bond.failure`.
 * - **This bond evaluates as a server.** A flag whose runtime is limited to
 *   "client" in PostHog never evaluates here; set the flag to "server" or
 *   "all", or pass `createProvider({ evaluationRuntime: 'all' })`.
 * - **`setFlag()` writes `rules` and `percentage` as ONE release condition**
 *   (every rule must match, then the percentage applies). Rule values must be
 *   strings, finite numbers or booleans — a list of them for `in` / `notIn`, a
 *   number for `gt` / `lt` — or `setFlag()` throws before any request. Flag
 *   names may contain only letters, numbers, hyphens and underscores.
 * - **Targeting made in the PostHog app is kept.** A flag with several release
 *   conditions, cohorts, variants or other operators reads back without
 *   `rules` / `percentage`, and `setFlag()` leaves its targeting untouched
 *   unless the `rules` or `percentage` you pass differ from what was read — so
 *   `setFlag({ ...flag, enabled: false })` only switches the flag off.
 * - **`deleteFlag()` is a soft delete** (PostHog refuses hard deletes; the flag
 *   can be restored in the PostHog app), and it THROWS on an unknown flag
 *   (`Feature flag not found: <name>`).
 * - **API errors surface as `PostHogApiError`** carrying `status` (HTTP),
 *   `code` (PostHog's error code — `authentication_failed`,
 *   `permission_denied`, `invalid_input`, …) and `body`. They are deliberately
 *   NOT tagged with `statusCode` / `errorKey`, so the API middleware returns its
 *   generic 500 instead of echoing PostHog's status to the caller. The flag
 *   management API is rate limited to 480 requests a minute per personal API
 *   key (a 429 `PostHogApiError`); flag evaluation is not.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './secrets.js'
export * from './transport.js'
export * from './types.js'
