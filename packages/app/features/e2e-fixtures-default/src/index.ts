/**
 * The `@playwright/test` drop-in for molecule apps: Playwright's `test`,
 * `expect` and `page`, with the browser supplied by the bonded e2e provider
 * and a console-error guard on the page fixture.
 *
 * Import `test` and `expect` from here instead of `@playwright/test` and
 * write ordinary Playwright specs. Which browser runs them is controlled by
 * the `@molecule/app-e2e` bond (`@molecule/app-e2e-playwright` for real
 * browsers, or `@molecule/app-e2e-preview` for the live preview tab).
 *
 * Tests using `page` carry the console-error guard: `pageerror` and
 * `console.error` events fail the test at teardown. For an expected same-origin
 * HTTP error response in one phase, use the `expectHttpResponse` fixture (or
 * `expectHttpResponse(page, options, run)`). For a known console error, push
 * `test.info().annotations.push({ type: 'allow-console-error', description: '<regex>' })`
 * before the error fires; `description` matches both `msg.text()` and `msg.location().url`.
 *
 * @example
 * ```ts
 * import { expect, test } from '@molecule/app-e2e-fixtures-default'
 *
 * // Quick Start: handle an expected unauthenticated 401 probe cleanly with scoped
 * // expectHttpResponse() while keeping unexpected 401s, other paths, and 500s fatal.
 * test('renders home and handles an expected unauth session probe', async ({ page, expectHttpResponse }) => {
 *   await expectHttpResponse(
 *     {
 *       method: 'GET',
 *       path: '/api/users/me',
 *       status: 401,
 *       phase: 'unauth-session-check',
 *       count: 1, // exact positive integer or { min, max }
 *     },
 *     async () => {
 *       await page.goto('/')
 *       await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
 *     },
 *   )
 * })
 * ```
 *
 * @example
 * ```ts
 * // Standalone helper form (same signature when using a custom page instance):
 * import { expect, expectHttpResponse, test } from '@molecule/app-e2e-fixtures-default'
 *
 * test('standalone expectHttpResponse helper', async ({ page }) => {
 *   await expectHttpResponse(
 *     page,
 *     { method: 'GET', path: '/api/users/me', status: 401, phase: 'initial-load', count: { min: 1, max: 1 } },
 *     async () => {
 *       await page.goto('/')
 *     },
 *   )
 * })
 * ```
 *
 * @remarks
 * ### Compact Contract (`expectHttpResponse`)
 *
 * - **Fixture or standalone helper:** destructure `expectHttpResponse` from the `test` fixture (`async ({ page, expectHttpResponse }) => ...`) or import `expectHttpResponse(page, options, run)` directly.
 * - **Exact scope (`ExpectedHttpResponseOptions`):** `{ method, path, status, phase, count?, origin? }`. `method` is exact (e.g. `'GET'`), `path` is same-origin (e.g. `'/api/users/me'`), `status` is exact (e.g. `401`), `phase` names the step in diagnostics, and `count` defaults to `1` (exact positive integer or `{ min, max }`).
 * - **Strict correlation:** active ONLY while `run()` executes. Correlates matching browser resource `console.error` events to observed `(origin, URL, status)` responses so expected unauth 401s pass while unexpected 401s, other endpoints/methods/queries, excess occurrences, out-of-phase errors, 500s, and `pageerror`/application `console.error` events still fail the test.
 *
 * ### Behavioral Guarantees
 *
 * - **Console-error guard (`withConsoleGuard`):** subscribes to `pageerror` and
 *   `console` (`type === 'error'`) and fails at teardown if any unallowed error
 *   was observed. `allow-console-error` annotation descriptions match against
 *   `msg.text()`, `msg.location().url`, formatted `url:line`, and the combined
 *   diagnostic `${text} (${location})` as a regex (falling back to substring).
 * - **Scoped expected HTTP responses (`expectHttpResponse`):** never grants a
 *   global exemption for any endpoint or status code. Each call is bound to
 *   exact HTTP `method`, same-origin `path`, exact `status`, named `phase`, and
 *   occurrence `count` (exact integer or `{ min, max }`), active only while
 *   its callback executes. Correlates browser HTTP resource `console.error`
 *   events strictly against individually observed matching responses by
 *   concrete `(origin, URL, status)`, tracks unexpected HTTP error responses
 *   across the entire test lifecycle, and retains ambiguous errors whenever any
 *   prior or concurrent unexpected response shares the same concrete URL and
 *   status; wrong methods, different query strings, other endpoints,
 *   cross-origin URLs, 500 responses, excess occurrences, out-of-phase
 *   responses, and all application exceptions (`pageerror` or app
 *   `console.error`) still fail the test. Fails immediately with
 *   `E2EUnsupportedError` on evaluate-only/preview providers that do not emit
 *   `page.on('response')` events.
 * - **Provider selection (`resolveE2EProviderName()`):** uses `MOL_E2E_PROVIDER`
 *   when set; inside a molecule sandbox (`/etc/mol/app-root`), selects
 *   `playwright` when a Playwright browser is installed and `preview` otherwise;
 *   defaults to `playwright` elsewhere. Set `MOL_E2E_SKIP_BROWSER_INSTALL=1`
 *   when managing browsers externally.
 * - **Preview transport capabilities (`@molecule/app-e2e-preview`):** supports
 *   navigation, `page.evaluate`, locators and `getBy*`, actions, `boundingBox`,
 *   `setViewportSize`, `page.request.*`, `waitFor*`, `console`/`pageerror`/
 *   `dialog`/`close` events, and standard `expect(locator)`/`expect(page)`
 *   matchers. Unsupported methods (screenshots, `page.route`, `waitForResponse`,
 *   element handles, `addInitScript`, `context.cookies`) throw naming the
 *   alternative (`page.evaluate()` or `MOL_E2E_PROVIDER=playwright`).
 * - **Viewport re-assertion:** over the preview, `page.setViewportSize` resizes
 *   the host frame and throws if the host cannot resize; navigations re-assert
 *   the requested size and warn if the host drifted.
 * - **`createEvaluatePage()`:** builds the Playwright-shaped `Page` adapter over
 *   any `E2ETransport`. `@playwright/test` is a peer dependency providing the
 *   runner and types.
 *
 * @module
 */

export * from './console-guard.js'
export * from './expect.js'
export * from './page.js'
export * from './playwright.js'
export * from './runtime.js'
export * from './test.js'
