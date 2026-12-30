/**
 * The console-error guard fixture: a test using the page subscribes to its
 * `pageerror` and `console.error` events and fails at teardown if any were
 * seen. It works over both bonds: the preview client forwards console output
 * and errors, so the guard sees the same events a real browser emits.
 *
 * Also provides {@link expectHttpResponse} (as both a fixture and standalone
 * helper) for narrowly scoping an expected same-origin HTTP error response to
 * an HTTP method, path, status code, test phase, and occurrence count while
 * correlating only the matching browser resource error.
 *
 * @module
 */

import type {
  ConsoleMessage,
  Page,
  PlaywrightTestArgs,
  PlaywrightTestOptions,
  PlaywrightWorkerArgs,
  PlaywrightWorkerOptions,
  Response,
  TestType,
} from '@playwright/test'

import { E2EUnsupportedError } from '@molecule/app-e2e'

import { isE2EPage } from './page.js'

type BaseTest = TestType<
  PlaywrightTestArgs & PlaywrightTestOptions,
  PlaywrightWorkerArgs & PlaywrightWorkerOptions
>

/** One captured browser error. */
export interface ConsoleErrorEntry {
  type: 'pageerror' | 'console.error'
  text: string
  location?: string
}

/**
 * Expected occurrence count for {@link ExpectedHttpResponseOptions}:
 * an exact positive integer, or an inclusive `{ min, max }` range.
 */
export type ExpectedHttpResponseCount = number | { min: number; max: number }

/**
 * Scoped expectation for a known HTTP response during one named test phase.
 *
 * Bound strictly to HTTP `method`, same-origin `path`, exact `status`,
 * named `phase`, and occurrence `count`. Never grants a global exemption.
 */
export interface ExpectedHttpResponseOptions {
  /** Exact HTTP method (for example `'GET'` or `'POST'`). */
  method: string
  /**
   * Same-origin path (for example `'/api/users/me'`, optionally with a query
   * string) or a same-origin `http(s):` URL. Cross-origin URLs never match.
   */
  path: string
  /** Exact HTTP status code expected (for example `401`). */
  status: number
  /** Named test phase label included in failure diagnostics. */
  phase: string
  /**
   * Expected occurrence count during `phase` (defaults to `1`). Pass a
   * positive integer for an exact count, or `{ min, max }` for a bounded range.
   */
  count?: ExpectedHttpResponseCount
  /**
   * Optional explicit origin override (for example `'http://127.0.0.1:4173'`).
   * Defaults to the current `page.url()` origin or Playwright's `baseURL`.
   */
  origin?: string
}

/** One observed HTTP response that matched an {@link ExpectedHttpResponseOptions} scope. */
export interface ObservedExpectedHttpResponse {
  method: string
  url: string
  status: number
}

/** Result returned when a scoped {@link expectHttpResponse} phase completes. */
export interface ExpectedHttpResponseResult<T = void> {
  phase: string
  method: string
  path: string
  status: number
  count: number
  responses: ObservedExpectedHttpResponse[]
  correlatedConsoleErrors: number
  value: T
}

/** Fixture callback signature exposed by {@link ConsoleGuardFixtures.expectHttpResponse}. */
export type ExpectHttpResponseFn = <T = void>(
  options: ExpectedHttpResponseOptions,
  run: () => Promise<T>,
) => Promise<ExpectedHttpResponseResult<T>>

/**
 * Substrings that are always ignored: browser noise that does not reflect app
 * bugs.
 */
export const ALWAYS_IGNORE: readonly RegExp[] = [
  // Vite HMR dev-only websocket reconnect warnings happen on the
  // test runner's first poll before vite is fully booted; harmless.
  /\[vite\].*connecting/i,
  /\[vite\].*server connection lost/i,
  // Service worker registration failures in headless Chrome: VitePWA
  // tries to register at /sw.js but our smoke build emits to /workbox-*
  // and Playwright fixtures the user-agent. Cosmetic.
  /service worker.*404/i,
  // Chrome DevTools' own probe for source maps on third-party CDN bundles
  // we don't ship maps for (Stripe, Google Maps, etc). Matches only
  // `https://`-hosted source maps so same-origin localhost issues are never
  // silenced.
  /devtools failed to load source ?map.*https:\/\//i,
]

/** Matches Chromium's browser-emitted HTTP resource failure message and captures its status code. */
const BROWSER_RESOURCE_STATUS_RE =
  /^Failed to load resource: the server responded with a status of (\d{3})\b/i

/** The fixture object `withConsoleGuard` adds to a test. */
export interface ConsoleGuardFixtures {
  consoleGuard: void
  expectHttpResponse: ExpectHttpResponseFn
}

interface ParsedExpectedTarget {
  rawPath: string
  pathname: string
  search: string | undefined
  explicitUrlOrigin: string | undefined
}

interface NormalizedExpectation {
  method: string
  target: ParsedExpectedTarget
  status: number
  phase: string
  minCount: number
  maxCount: number
  explicitOrigin: string | undefined
}

interface RecordedExpectedResponse extends ObservedExpectedHttpResponse {
  origin: string
  canonicalUrl: string
  key: string
}

interface PendingResourceError {
  entry: ConsoleErrorEntry
  origin: string
  canonicalUrl: string
  status: number
  key: string
}

interface ActivePhaseState {
  expectation: NormalizedExpectation
  responses: RecordedExpectedResponse[]
  pendingResourceErrors: PendingResourceError[]
}

interface ConsoleGuardController {
  expectHttpResponse: ExpectHttpResponseFn
}

const controllersByPage = new WeakMap<Page, ConsoleGuardController>()

/**
 * Parses an `http:` or `https:` URL string and returns its canonical origin.
 *
 * @param raw - Candidate URL string.
 * @returns Canonical origin, or `undefined` when invalid or non-HTTP(S).
 */
function parseOrigin(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
    return parsed.origin
  } catch (_error) {
    return undefined
  }
}

/**
 * Resolves the active same-origin boundary from explicit option, `page.url()`, or `baseURL`.
 *
 * @param page - Playwright `Page`.
 * @param baseURL - Project configured `baseURL`, if any.
 * @param explicitOrigin - Caller-supplied origin override, if any.
 * @returns Resolved origin string, or `undefined`.
 */
function resolvePageOrigin(
  page: Page,
  baseURL: string | undefined,
  explicitOrigin: string | undefined,
): string | undefined {
  if (explicitOrigin) return explicitOrigin
  const fromPage = parseOrigin(typeof page.url === 'function' ? page.url() : undefined)
  if (fromPage) return fromPage
  return parseOrigin(baseURL)
}

/**
 * Validates and splits a root-relative path or same-origin URL for `expectHttpResponse`.
 *
 * @param rawPath - Caller-supplied path or URL.
 * @returns Parsed pathname, optional search string, and optional explicit origin.
 */
function parseExpectedTarget(rawPath: string): ParsedExpectedTarget {
  const trimmed = rawPath.trim()
  if (!trimmed) {
    throw new Error('expectHttpResponse requires a non-empty same-origin path')
  }
  if (/[\s\r\n\0]/.test(trimmed)) {
    throw new Error(`Invalid expectHttpResponse path "${rawPath}": whitespace is not allowed`)
  }
  if (/^https?:\/\//i.test(trimmed)) {
    let parsed: URL
    try {
      parsed = new URL(trimmed)
    } catch (error) {
      throw new Error(`Invalid expectHttpResponse URL "${rawPath}"`, { cause: error })
    }
    if (parsed.username || parsed.password || parsed.hash) {
      throw new Error(
        `Invalid expectHttpResponse URL "${rawPath}": credentials and fragments are not allowed`,
      )
    }
    return {
      rawPath: trimmed,
      pathname: parsed.pathname,
      search: trimmed.includes('?') ? parsed.search : undefined,
      explicitUrlOrigin: parsed.origin,
    }
  }
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.includes('#')) {
    throw new Error(
      `Invalid expectHttpResponse path "${rawPath}": must be a root-relative path starting with "/"`,
    )
  }
  const parsed = new URL(trimmed, 'http://molecule.invalid')
  return {
    rawPath: trimmed,
    pathname: parsed.pathname,
    search: trimmed.includes('?') ? parsed.search : undefined,
    explicitUrlOrigin: undefined,
  }
}

/**
 * Validates and normalizes `ExpectedHttpResponseOptions` before opening a phase window.
 *
 * @param options - Caller options.
 * @param page - Guarded Playwright `Page`.
 * @param baseURL - Project `baseURL`, if configured.
 * @returns Normalized internal expectation descriptor.
 */
function normalizeExpectation(
  options: ExpectedHttpResponseOptions,
  page: Page,
  baseURL: string | undefined,
): NormalizedExpectation {
  const method = options.method.trim().toUpperCase()
  if (!method || !/^[A-Z]+$/.test(method)) {
    throw new Error(`Invalid expectHttpResponse method "${options.method}"`)
  }
  const phase = options.phase.trim()
  if (!phase) {
    throw new Error('expectHttpResponse requires a non-empty phase name')
  }
  if (!Number.isInteger(options.status) || options.status < 100 || options.status > 599) {
    throw new Error(
      `Invalid expectHttpResponse status "${String(options.status)}": must be an integer 100..599`,
    )
  }
  const explicitOrigin = options.origin ? parseOrigin(options.origin) : undefined
  if (options.origin && !explicitOrigin) {
    throw new Error(`Invalid expectHttpResponse origin "${options.origin}": must be http(s)`)
  }
  const target = parseExpectedTarget(options.path)
  const knownOrigin = resolvePageOrigin(page, baseURL, explicitOrigin)
  if (target.explicitUrlOrigin && knownOrigin && target.explicitUrlOrigin !== knownOrigin) {
    throw new Error(
      `expectHttpResponse path "${options.path}" must be same-origin with "${knownOrigin}"`,
    )
  }

  let minCount = 1
  let maxCount = 1
  if (typeof options.count === 'number') {
    if (!Number.isInteger(options.count) || options.count < 1) {
      throw new Error(
        `Invalid expectHttpResponse count "${String(options.count)}": must be an integer >= 1`,
      )
    }
    minCount = options.count
    maxCount = options.count
  } else if (options.count !== undefined) {
    const { min, max } = options.count
    if (!Number.isInteger(min) || !Number.isInteger(max) || min < 0 || max < 1 || min > max) {
      throw new Error(
        `Invalid expectHttpResponse count range { min: ${String(min)}, max: ${String(max)} }`,
      )
    }
    minCount = min
    maxCount = max
  }

  return {
    method,
    target,
    status: options.status,
    phase,
    minCount,
    maxCount,
    explicitOrigin,
  }
}

/**
 * Checks whether an observed response or console-error URL matches the expected
 * same-origin pathname (and query string when specified).
 *
 * @param rawUrl - Observed full URL.
 * @param expectation - Active normalized expectation.
 * @param page - Guarded Playwright `Page`.
 * @param baseURL - Project `baseURL`, if configured.
 * @returns `true` when the URL is same-origin and matches the expected path.
 */
function matchesTargetUrl(
  rawUrl: string,
  expectation: NormalizedExpectation,
  page: Page,
  baseURL: string | undefined,
): boolean {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch (_error) {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  const allowedOrigin = resolvePageOrigin(page, baseURL, expectation.explicitOrigin)
  if (!allowedOrigin || parsed.origin !== allowedOrigin) return false
  if (
    expectation.target.explicitUrlOrigin &&
    expectation.target.explicitUrlOrigin !== allowedOrigin
  ) {
    return false
  }
  if (parsed.pathname !== expectation.target.pathname) return false
  if (expectation.target.search !== undefined && parsed.search !== expectation.target.search) {
    return false
  }
  return true
}

/**
 * Parses an `http:` or `https:` URL string into its canonical origin and
 * fragment-free concrete URL for exact response/console-error correlation.
 *
 * @param rawUrl - Observed HTTP response or browser console location URL.
 * @returns Canonical origin and concrete URL, or `undefined` when invalid/non-HTTP(S).
 */
function parseConcreteUrl(rawUrl: string): { origin: string; canonicalUrl: string } | undefined {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch (_error) {
    return undefined
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
  parsed.hash = ''
  return {
    origin: parsed.origin,
    canonicalUrl: parsed.href,
  }
}

/**
 * Builds an unambiguous correlation key binding exact HTTP status, origin, and
 * concrete URL (including pathname and query string).
 *
 * @param origin - Canonical `http(s):` origin.
 * @param canonicalUrl - Fragment-free concrete URL.
 * @param status - Exact HTTP status code.
 * @returns Composite correlation key.
 */
function concreteCorrelationKey(origin: string, canonicalUrl: string, status: number): string {
  return `${status}\0${origin}\0${canonicalUrl}`
}

/**
 * Returns `true` when `page` can observe browser HTTP responses via
 * `page.on('response', ...)` and `page.off('response', ...)`.
 *
 * @param page - Playwright `Page` or evaluate-only preview page proxy.
 * @returns `true` for real browser pages supporting response listeners.
 */
function supportsResponseObservation(page: Page): boolean {
  const candidate: unknown = page
  if (isE2EPage(candidate)) return false
  return typeof page.on === 'function' && typeof page.off === 'function'
}

/**
 * Fails immediately with an explicit {@link E2EUnsupportedError} when `page`
 * cannot observe browser HTTP responses via `page.on('response', ...)`.
 *
 * @param page - Playwright `Page` or evaluate-only preview page proxy.
 */
function assertResponseObservationSupported(page: Page): void {
  const candidate: unknown = page
  if (isE2EPage(candidate)) {
    throw new E2EUnsupportedError(
      'expectHttpResponse()',
      'HTTP response observation via page.on("response") requires a real browser; run the spec with MOL_E2E_PROVIDER=playwright (or @molecule/app-e2e-playwright), or assert responses directly with page.request or page.evaluate(() => fetch(...)).',
      candidate.bondName,
    )
  }
  if (typeof page.on !== 'function' || typeof page.off !== 'function') {
    throw new E2EUnsupportedError(
      'expectHttpResponse()',
      'HTTP response observation requires page.on("response") and page.off("response"); run the spec with MOL_E2E_PROVIDER=playwright (or @molecule/app-e2e-playwright).',
    )
  }
}

/**
 * Formats an expected count or inclusive count range for diagnostics.
 *
 * @param min - Minimum expected occurrences.
 * @param max - Maximum expected occurrences.
 * @returns Human-readable count string.
 */
function formatExpectedCount(min: number, max: number): string {
  return min === max ? String(min) : `${min}..${max}`
}

/**
 * Matches a captured error's text and optional source location against an
 * `allow-console-error` annotation description.
 *
 * Tests `text`, the raw `locationUrl` (from `msg.location().url`), the
 * formatted `location` (`url:line`), and the combined diagnostic string
 * `${text} (${location})`, so both text-only and URL-aware patterns match.
 */
export function matchesAllowedConsoleError(
  text: string,
  description: string | undefined,
  locationUrl?: string,
  location?: string,
): boolean {
  if (description === undefined) return true // no description = allow everything
  const candidates: string[] = [text]
  if (locationUrl) candidates.push(locationUrl)
  if (location && location !== locationUrl) candidates.push(location)
  if (location) candidates.push(`${text} (${location})`)
  else if (locationUrl) candidates.push(`${text} (${locationUrl})`)

  try {
    const re = new RegExp(description)
    return candidates.some((candidate) => re.test(candidate))
  } catch (_error) {
    // Not a valid regex: treat the annotation description as a literal substring.
    return candidates.some((candidate) => candidate.includes(description))
  }
}

/**
 * Scope an expected same-origin HTTP response to a specific method, path,
 * status code, test phase, and occurrence count on a console-guarded `page`.
 *
 * Correlates at most one browser HTTP resource `console.error` per verified
 * matching HTTP response (up to the declared occurrence count). Unexpected
 * statuses, wrong methods, other endpoints, cross-origin URLs, excess
 * occurrences, responses outside the phase, and application exceptions
 * (`pageerror` or app `console.error`) still fail the console guard.
 *
 * Prefer the `expectHttpResponse` fixture on `test` when available; this
 * standalone helper delegates to the same guard attached to `page`.
 *
 * @param page - A Playwright `Page` guarded by {@link withConsoleGuard}.
 * @param options - Scoped HTTP expectation bound to method, path, status, phase, and count.
 * @param run - Async callback representing the test phase during which the response is expected.
 * @returns Matched response count, observed responses, correlated error count, and `run()` result.
 */
export async function expectHttpResponse<T = void>(
  page: Page,
  options: ExpectedHttpResponseOptions,
  run: () => Promise<T>,
): Promise<ExpectedHttpResponseResult<T>> {
  const controller = controllersByPage.get(page)
  if (!controller) {
    throw new Error(
      'expectHttpResponse(page, ...) requires a page guarded by withConsoleGuard (use the `test` fixture from @molecule/app-e2e-fixtures-default).',
    )
  }
  return controller.expectHttpResponse(options, run)
}

/**
 * Extend a Playwright `test` with a console-error guard and scoped
 * `expectHttpResponse` fixture that attach when the test requests `page`.
 *
 * To allow a known error message or URL, push an annotation with
 * `test.info().annotations.push({ type: 'allow-console-error', description: '<regex>' })`
 * before the error fires; `description` is matched against both `msg.text()`
 * and `msg.location().url`. For an expected same-origin HTTP error response
 * (such as an expired-session `401` during a specific phase), prefer the
 * `expectHttpResponse` fixture instead of a broad console-error exemption.
 */
export const withConsoleGuard = (
  base: BaseTest,
): TestType<
  PlaywrightTestArgs & PlaywrightTestOptions & ConsoleGuardFixtures,
  PlaywrightWorkerArgs & PlaywrightWorkerOptions
> =>
  base.extend<ConsoleGuardFixtures>({
    consoleGuard: async ({ page: _page }, use) => use(),
    expectHttpResponse: async ({ page }, use) => {
      const controller = controllersByPage.get(page)
      if (!controller) {
        throw new Error(
          'expectHttpResponse fixture could not find the console-guard controller for this page.',
        )
      }
      await use(controller.expectHttpResponse)
    },
    page: async ({ page }, use, testInfo) => {
      const buffer: ConsoleErrorEntry[] = []
      const activePhases: ActivePhaseState[] = []
      const unexpectedErrorResponseKeys = new Set<string>()
      const baseURL = testInfo.project?.use?.baseURL
      let responseListenerAttached = false

      const shouldIgnore = (text: string, locationUrl?: string, location?: string): boolean => {
        if (ALWAYS_IGNORE.some((re) => re.test(text))) return true
        return testInfo.annotations
          .filter((a) => a.type === 'allow-console-error')
          .some((a) => matchesAllowedConsoleError(text, a.description, locationUrl, location))
      }

      const onResponse = (response: Response): void => {
        const method = response.request().method().toUpperCase()
        const status = response.status()
        const url = response.url()
        const concrete = parseConcreteUrl(url)
        const key = concrete
          ? concreteCorrelationKey(concrete.origin, concrete.canonicalUrl, status)
          : undefined
        for (let i = activePhases.length - 1; i >= 0; i--) {
          const state = activePhases[i]!
          const { expectation } = state
          if (
            concrete &&
            key &&
            expectation.method === method &&
            expectation.status === status &&
            matchesTargetUrl(url, expectation, page, baseURL)
          ) {
            state.responses.push({
              method,
              url,
              origin: concrete.origin,
              canonicalUrl: concrete.canonicalUrl,
              status,
              key,
            })
            if (status >= 400 && state.responses.length > expectation.maxCount) {
              unexpectedErrorResponseKeys.add(key)
            }
            return
          }
        }
        // Any observed HTTP error response that did not match an active phase
        // (before, between, during, or after phases) taints that exact
        // (status, origin, URL) across the test lifecycle so a delayed browser
        // resource console.error from it can never be consumed by a subsequent
        // expectHttpResponse phase.
        if (key && status >= 400) {
          unexpectedErrorResponseKeys.add(key)
        }
      }

      const onPageError = (err: Error): void => {
        const text = err.message || String(err)
        if (shouldIgnore(text)) return
        buffer.push({ type: 'pageerror', text })
      }

      const onConsole = (msg: ConsoleMessage): void => {
        if (msg.type() !== 'error') return
        const text = msg.text()
        const loc = msg.location()
        const locationUrl = loc?.url || undefined
        const location = locationUrl ? `${locationUrl}:${loc.lineNumber}` : undefined
        if (shouldIgnore(text, locationUrl, location)) return

        const entry: ConsoleErrorEntry = {
          type: 'console.error',
          text,
          location,
        }

        if (activePhases.length > 0 && locationUrl) {
          const statusMatch = BROWSER_RESOURCE_STATUS_RE.exec(text)
          const concrete = statusMatch ? parseConcreteUrl(locationUrl) : undefined
          if (statusMatch && concrete) {
            const parsedStatus = Number(statusMatch[1])
            const key = concreteCorrelationKey(concrete.origin, concrete.canonicalUrl, parsedStatus)
            for (let i = activePhases.length - 1; i >= 0; i--) {
              const state = activePhases[i]!
              if (
                state.expectation.status === parsedStatus &&
                matchesTargetUrl(concrete.canonicalUrl, state.expectation, page, baseURL)
              ) {
                state.pendingResourceErrors.push({
                  entry,
                  origin: concrete.origin,
                  canonicalUrl: concrete.canonicalUrl,
                  status: parsedStatus,
                  key,
                })
                return
              }
            }
          }
        }

        buffer.push(entry)
      }

      const runExpectedHttpResponse: ExpectHttpResponseFn = async (options, run) => {
        assertResponseObservationSupported(page)
        if (!responseListenerAttached) {
          page.on('response', onResponse)
          responseListenerAttached = true
        }
        const expectation = normalizeExpectation(options, page, baseURL)
        const state: ActivePhaseState = {
          expectation,
          responses: [],
          pendingResourceErrors: [],
        }
        activePhases.push(state)

        let runError: unknown
        let hasRunError = false
        let value: Awaited<ReturnType<typeof run>> | undefined
        let correlatedConsoleErrors = 0
        try {
          value = await run()
        } catch (error) {
          runError = error
          hasRunError = true
        } finally {
          const idx = activePhases.indexOf(state)
          if (idx !== -1) activePhases.splice(idx, 1)

          // Build per-concrete-(status, origin, URL) correlation budgets from
          // individually observed matching responses (within maxCount). Never
          // correlate errors solely by count, across different concrete URLs,
          // or when any unexpected HTTP error response tainted that key.
          const allowedBudgetByKey = new Map<string, number>()
          const eligibleResponses = state.responses.slice(0, expectation.maxCount)
          for (const response of eligibleResponses) {
            allowedBudgetByKey.set(response.key, (allowedBudgetByKey.get(response.key) ?? 0) + 1)
          }

          for (const pending of state.pendingResourceErrors) {
            const remaining = allowedBudgetByKey.get(pending.key) ?? 0
            const ambiguous = unexpectedErrorResponseKeys.has(pending.key)
            if (!ambiguous && remaining > 0) {
              allowedBudgetByKey.set(pending.key, remaining - 1)
              correlatedConsoleErrors += 1
              continue
            }
            // If an enclosing active phase expects this exact concrete resource
            // and no unexpected error response tainted it, hand it up cleanly.
            let handedOff = false
            if (!ambiguous) {
              for (let i = activePhases.length - 1; i >= 0; i--) {
                const parent = activePhases[i]!
                if (
                  parent.expectation.status === pending.status &&
                  matchesTargetUrl(pending.canonicalUrl, parent.expectation, page, baseURL)
                ) {
                  parent.pendingResourceErrors.push(pending)
                  handedOff = true
                  break
                }
              }
            }
            if (!handedOff) {
              buffer.push(pending.entry)
            }
          }
        }

        if (hasRunError) {
          throw runError
        }

        const observedCount = state.responses.length
        if (observedCount < expectation.minCount || observedCount > expectation.maxCount) {
          throw new Error(
            `Expected HTTP response count mismatch in phase "${expectation.phase}" for ` +
              `${expectation.method} ${expectation.target.rawPath} (${expectation.status}): ` +
              `expected ${formatExpectedCount(expectation.minCount, expectation.maxCount)}, ` +
              `observed ${observedCount}.`,
          )
        }

        return {
          phase: expectation.phase,
          method: expectation.method,
          path: expectation.target.rawPath,
          status: expectation.status,
          count: observedCount,
          responses: state.responses.map(({ method, url, status }) => ({ method, url, status })),
          correlatedConsoleErrors,
          value: value as Awaited<ReturnType<typeof run>>,
        }
      }

      controllersByPage.set(page, { expectHttpResponse: runExpectedHttpResponse })
      if (supportsResponseObservation(page)) {
        page.on('response', onResponse)
        responseListenerAttached = true
      }
      page.on('pageerror', onPageError)
      page.on('console', onConsole)

      try {
        await use(page)
      } finally {
        activePhases.length = 0
        if (responseListenerAttached && typeof page.off === 'function') {
          page.off('response', onResponse)
          responseListenerAttached = false
        }
        controllersByPage.delete(page)
        page.off('pageerror', onPageError)
        page.off('console', onConsole)
      }

      if (buffer.length > 0) {
        const lines = buffer
          .map((e) => `  - [${e.type}] ${e.text}${e.location ? `  (${e.location})` : ''}`)
          .join('\n')
        throw new Error(
          `Browser console error(s) during test (${buffer.length}):\n${lines}\n\n` +
            `If an HTTP error response is genuinely expected in one phase, wrap that step with\n` +
            `  await expectHttpResponse({ method, path, status, phase, count: 1 }, async () => { ... })\n` +
            `Or allow a known console error with\n` +
            `  test.info().annotations.push({ type: 'allow-console-error', description: '<regex>' })\n` +
            `before the error fires.`,
        )
      }
    },
  })
