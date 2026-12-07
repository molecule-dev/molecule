/**
 * Mozilla Readability implementation of WebContentProvider.
 *
 * Fetches a URL in this process (bounded global fetch) and extracts readable
 * content with Mozilla Readability + Turndown (GFM), or extracts from HTML
 * the caller already has — no browser, no JS execution, no vendor account.
 *
 * @remarks
 * **A `url:` fetch runs from YOUR machine's network, and reaches public
 * addresses only.** The URL, and every redirect it follows, is checked: a
 * target that is (or resolves to) a private, loopback or link-local address —
 * `169.254.169.254`, `localhost`, your own network — is refused before a
 * request is made, so a URL a person supplies cannot read inside your network.
 * To read pages inside your own network, pass `allowPrivateNetworks: true` to
 * `createProvider`. `http://` URLs still cross the internet in cleartext.
 *
 * `mode: 'browser'` is REFUSED here on purpose: this provider never executes
 * page JavaScript (the extraction DOM has no `runScripts`), so claiming a
 * browser mode would lie about what the content is. A Chromium-backed
 * provider (the hosted one) serves that mode.
 *
 * @module
 */

import type { Agent } from 'undici'

import type { WebContentOptions, WebContentProvider } from '@molecule/api-web-content'

import { extractReadable, WEB_CONTENT_LIMITS } from './extract.js'
import {
  assertPublicLiteral,
  createPublicOnlyAgent,
  isRefusal,
  PRIVATE_TARGET,
} from './public-only.js'
import type { ReadabilityWebContentConfig } from './types.js'

/** Per-fetch limits, enforced before any network work. */
export const FETCH_LIMITS = {
  maxUrlChars: 2048,
  /** Bytes of response body read before the fetch is refused. */
  maxFetchBytes: 3 * 1024 * 1024,
  maxRedirects: 20,
} as const

/** Every guarded request's connection is opened through this agent. */
const publicOnly = createPublicOnlyAgent()

/**
 * Validates one read the way the hosted service does — before any work — and
 * returns the sanitized fields.
 *
 * @param source - What to read (exactly one of `url` / `html`).
 * @param options - The caller's options.
 * @returns The sanitized plan.
 * @throws {Error} Naming the first field that is out of contract.
 */
function planRead(
  source: { url?: string; html?: string; baseUrl?: string },
  options?: WebContentOptions,
): {
  url?: string
  html?: string
  baseUrl?: string
  format: 'markdown' | 'text'
  includeLinks: boolean
} {
  const hasUrl = typeof source.url === 'string'
  const hasHtml = typeof source.html === 'string'
  if (hasUrl === hasHtml) {
    throw new Error('Pass exactly one of "url" or "html".')
  }
  const url = hasUrl ? (source.url as string).trim() : undefined
  const html = hasHtml ? (source.html as string) : undefined
  if (url !== undefined) {
    if (url.length === 0 || url.length > FETCH_LIMITS.maxUrlChars) {
      throw new Error(`"url" must be 1-${FETCH_LIMITS.maxUrlChars} characters.`)
    }
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch (_error) {
      // Intentional: the parse failure becomes the field error below.
      throw new Error('"url" must be an absolute http(s) URL.', { cause: _error })
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('"url" must be an absolute http(s) URL.')
    }
  }
  if (html !== undefined) {
    if (html.length === 0) throw new Error('"html" must be non-empty text.')
    if (html.length > WEB_CONTENT_LIMITS.maxHtmlChars) {
      throw new Error(
        `"html" is ${html.length} characters; the limit is ${WEB_CONTENT_LIMITS.maxHtmlChars}.`,
      )
    }
  }
  const baseUrl =
    typeof source.baseUrl === 'string' && source.baseUrl.length > 0 ? source.baseUrl : undefined
  if (baseUrl !== undefined) {
    try {
      const parsed = new URL(baseUrl)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('scheme')
    } catch (_error) {
      // Intentional: the parse failure becomes the field error below.
      throw new Error('"baseUrl" must be an absolute http(s) URL.', { cause: _error })
    }
  }
  if (options?.mode !== undefined && options.mode !== 'raw') {
    throw new Error(
      'mode "browser" needs a browser engine; this provider never executes page JavaScript. Use a Chromium-backed provider (the hosted molecule.dev one) for script-rendered pages.',
    )
  }
  const format = options?.format === 'text' ? 'text' : 'markdown'
  if (options?.format !== undefined && options.format !== 'markdown' && options.format !== 'text') {
    throw new Error('"options.format" must be "markdown" or "text".')
  }
  if (options?.includeLinks !== undefined && typeof options.includeLinks !== 'boolean') {
    throw new Error('"options.includeLinks" must be a boolean.')
  }
  if (options?.settleMs !== undefined) {
    if (!Number.isInteger(options.settleMs) || options.settleMs < 0 || options.settleMs > 5000) {
      throw new Error('"options.settleMs" must be an integer from 0 to 5000.')
    }
    if (options.settleMs > 0) {
      throw new Error(
        '"options.settleMs" waits for client-side rendering, which this provider never runs.',
      )
    }
  }
  return {
    url,
    html,
    baseUrl,
    format,
    includeLinks: options?.includeLinks === true,
  }
}

/**
 * Creates a Readability-backed web content provider.
 *
 * @param config - Optional provider configuration (timeout, byte cap, UA).
 * @returns A `WebContentProvider` backed by Mozilla Readability in this process.
 */
export const createProvider = (config?: ReadabilityWebContentConfig): WebContentProvider => {
  const timeoutMs = config?.timeoutMs ?? 30_000
  const maxFetchBytes = config?.maxFetchBytes ?? FETCH_LIMITS.maxFetchBytes
  const userAgent = config?.userAgent ?? 'molecule-web-content/1.0 (+https://www.molecule.dev)'

  const allowPrivate = config?.allowPrivateNetworks === true

  /** The body of a response, read incrementally and refused past the cap. */
  const readBounded = async (response: Response): Promise<Buffer> => {
    const reader = response.body?.getReader()
    if (!reader) return Buffer.alloc(0)
    const chunks: Buffer[] = []
    let size = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > maxFetchBytes) {
        // Cancel is cleanup on the way to the size-cap throw below; whether
        // the cancel itself succeeded cannot change that error.
        await reader.cancel().catch((_error) => {})
        throw new Error(
          `The page is over ${(maxFetchBytes / (1024 * 1024)).toFixed(0)} MB — refused rather than read into memory.`,
        )
      }
      chunks.push(Buffer.from(value))
    }
    return Buffer.concat(chunks)
  }

  /** One request, with no redirect followed on its own. */
  const request = async (url: string, signal: AbortSignal): Promise<Response> => {
    try {
      return await fetch(url, {
        redirect: 'manual',
        headers: {
          'user-agent': userAgent,
          accept: 'text/html,application/xhtml+xml,text/*;q=0.9,*/*;q=0.1',
        },
        signal,
        ...(allowPrivate ? {} : { dispatcher: publicOnly }),
      } as RequestInit & { dispatcher?: Agent })
    } catch (error) {
      // The agent refuses while opening the connection; fetch reports that as "fetch failed".
      if (isRefusal(error)) throw new Error(PRIVATE_TARGET, { cause: error })
      throw error
    }
  }

  /**
   * One bounded page read. Redirects are followed here, one hop at a time, so
   * every hop's target gets the same check as the first: an address written in
   * the URL is refused up front, and a name is judged when the connection is
   * opened. With automatic redirect following, a redirect to a bare private
   * address would be dialled with no check at all.
   */
  const fetchBounded = async (
    start: string,
  ): Promise<{ body: Buffer; response: Response; finalUrl: string }> => {
    const signal = AbortSignal.timeout(timeoutMs)
    let url = start
    for (let hop = 0; ; hop++) {
      if (!allowPrivate) assertPublicLiteral(new URL(url))
      const response = await request(url, signal)
      const redirecting = response.status >= 300 && response.status < 400
      const location = redirecting ? response.headers.get('location') : null
      if (location === null) {
        return { body: await readBounded(response), response, finalUrl: url }
      }
      await response.body?.cancel()
      if (hop >= FETCH_LIMITS.maxRedirects) {
        throw new Error(`The page redirects more than ${FETCH_LIMITS.maxRedirects} times.`)
      }
      const next = new URL(location, url)
      if (next.protocol !== 'http:' && next.protocol !== 'https:') {
        throw new Error('"url" must be an absolute http(s) URL.')
      }
      url = next.toString()
    }
  }

  const provider: WebContentProvider = {
    async fetch(source, options) {
      const plan = planRead(source as { url?: string; html?: string; baseUrl?: string }, options)
      if (plan.url === undefined) throw new Error('Pass exactly one of "url" or "html".')
      const { body, response, finalUrl } = await fetchBounded(plan.url)
      const extracted = extractReadable(body.toString('utf8'), {
        baseUrl: finalUrl || plan.url,
        format: plan.format,
        includeLinks: plan.includeLinks,
      })
      return {
        url: plan.url,
        finalUrl,
        statusCode: response.status,
        ...(response.headers.get('content-type')
          ? { contentType: response.headers.get('content-type') as string }
          : {}),
        title: extracted.title,
        description: extracted.description,
        content: extracted.content,
        format: extracted.format,
        links: extracted.links,
        truncated: extracted.truncated,
        bytes: body.byteLength,
      }
    },

    async extract(source, options) {
      const plan = planRead(source as { url?: string; html?: string; baseUrl?: string }, options)
      if (plan.html === undefined) throw new Error('Pass exactly one of "url" or "html".')
      const extracted = extractReadable(plan.html, {
        baseUrl: plan.baseUrl,
        format: plan.format,
        includeLinks: plan.includeLinks,
      })
      return {
        ...(plan.baseUrl ? { url: plan.baseUrl } : {}),
        title: extracted.title,
        description: extracted.description,
        content: extracted.content,
        format: extracted.format,
        links: extracted.links,
        truncated: extracted.truncated,
        bytes: Buffer.byteLength(plan.html, 'utf8'),
      }
    },
  }
  return provider
}

/**
 * Default Readability web content provider instance, lazily initialized on first access.
 */
let _provider: WebContentProvider | null = null

/**
 * The provider implementation, lazily initialized with default config.
 */
export const provider: WebContentProvider = new Proxy({} as WebContentProvider, {
  get(_, prop, receiver) {
    if (!_provider) _provider = createProvider()
    return Reflect.get(_provider, prop, receiver)
  },
  // set trap: methods run with `this` bound to the proxy — without it, instance-state writes land on the dummy target and are lost (see api-push-notifications-web-push)
  set(_, prop, value) {
    if (!_provider) _provider = createProvider()
    return Reflect.set(_provider, prop, value)
  },
})
