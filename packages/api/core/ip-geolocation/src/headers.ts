/**
 * Reads the visitor location edge networks (Cloudflare, Vercel, Fly.io) add
 * to each request, so an app behind one gets a location with no lookup.
 *
 * @module
 */

import { normalizeGeoFields } from './fields.js'
import { normalizeIp } from './ip.js'
import type {
  ExtractGeoFromHeadersOptions,
  GeoFields,
  GeoHeaderSource,
  HeaderGeoLocation,
  HeaderSource,
  RawGeoFields,
} from './types.js'

/** Every edge network, outermost first: Cloudflare can front Vercel or Fly, never the reverse. */
const ALL_SOURCES: readonly GeoHeaderSource[] = ['cloudflare', 'vercel', 'fly']

/** Reads one request header by its lowercase name. */
type HeaderReader = (name: string) => string | undefined

/** Strict UTF-8 decoder: throws instead of substituting U+FFFD. */
const utf8 = new TextDecoder('utf-8', { fatal: true })

/**
 * Whether a headers object is a Fetch API `Headers` (has a `get()` method).
 * @param headers - The headers object.
 * @returns `true` for a `Headers`-like object, `false` for a plain record.
 */
const isFetchHeaders = (headers: HeaderSource): headers is { get(name: string): string | null } =>
  'get' in headers && typeof headers.get === 'function'

/**
 * Reads one header from a `Headers` object or a plain record (case-insensitively).
 * @param headers - The request headers.
 * @param name - The lowercase header name.
 * @returns The first value, or `undefined` when the header is absent.
 */
const readHeader = (headers: HeaderSource, name: string): string | undefined => {
  if (isFetchHeaders(headers)) return headers.get(name) ?? undefined
  let value = Object.hasOwn(headers, name) ? headers[name] : undefined
  if (value === undefined) {
    // Node lowercases incoming header names; a hand-built record may not.
    const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === name)
    value = key === undefined ? undefined : headers[key]
  }
  return typeof value === 'string' ? value : value?.[0]
}

/**
 * Repairs UTF-8 text that arrived as Latin-1: HTTP header values are bytes,
 * and Node and Fetch read them one character per byte, so `Zürich` sent as
 * UTF-8 reads as `ZÃ¼rich`. Text that is not valid UTF-8 that way (plain
 * ASCII, real Latin-1) is returned unchanged.
 * @param text - The header value.
 * @returns The repaired text.
 */
const repairUtf8 = (text: string): string => {
  let hasHighByte = false
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code > 0xff) return text
    if (code >= 0x80) hasHighByte = true
  }
  if (!hasHighByte) return text
  try {
    return utf8.decode(Uint8Array.from(text, (char) => char.charCodeAt(0)))
  } catch (_error) {
    // Intentional: not UTF-8 read as Latin-1, so the text is kept as it arrived.
    return text
  }
}

/**
 * Reads a free-text header value (a city or region name).
 * @param value - The raw header value.
 * @param percentEncoded - Whether the edge percent-encodes non-ASCII characters (Vercel).
 * @returns The decoded text, or `undefined` when the header is absent.
 */
const headerText = (value: string | undefined, percentEncoded = false): string | undefined => {
  if (value === undefined) return undefined
  let text = value
  if (percentEncoded && text.includes('%')) {
    try {
      text = decodeURIComponent(text)
    } catch (_error) {
      // Intentional: a malformed escape is kept as sent rather than dropped.
    }
  }
  return repairUtf8(text)
}

/**
 * Builds location fields from one edge's raw header values.
 * @param raw - The edge's raw header values; `undefined` for each absent header.
 * @returns The validated fields, or `undefined` when the edge sent none of its
 *   location headers (so the next edge is tried).
 */
const geoFrom = (raw: RawGeoFields): GeoFields | undefined =>
  Object.values(raw).some((value) => value !== undefined) ? normalizeGeoFields(raw) : undefined

/**
 * Reads Cloudflare's visitor location headers.
 * @param get - The header reader.
 * @returns The location, or `undefined` when no Cloudflare location header was sent.
 */
const cloudflareGeo = (get: HeaderReader): GeoFields | undefined =>
  geoFrom({
    countryCode: get('cf-ipcountry'),
    region: headerText(get('cf-region')) ?? get('cf-region-code'),
    city: headerText(get('cf-ipcity')),
    postalCode: get('cf-postal-code'),
    latitude: get('cf-iplatitude'),
    longitude: get('cf-iplongitude'),
    timezone: get('cf-timezone'),
  })

/**
 * Reads Vercel's visitor location headers.
 * @param get - The header reader.
 * @returns The location, or `undefined` when no Vercel location header was sent.
 */
const vercelGeo = (get: HeaderReader): GeoFields | undefined =>
  geoFrom({
    countryCode: get('x-vercel-ip-country'),
    region: get('x-vercel-ip-country-region'),
    city: headerText(get('x-vercel-ip-city'), true),
    postalCode: get('x-vercel-ip-postal-code'),
    latitude: get('x-vercel-ip-latitude'),
    longitude: get('x-vercel-ip-longitude'),
    timezone: get('x-vercel-ip-timezone'),
  })

/**
 * Reads the client IP and visitor location that an edge network added to a
 * request, with no lookup and no vendor quota.
 *
 * - **Client IP** — the first valid address among `cf-connecting-ip`, the
 *   first entry of `x-vercel-forwarded-for`, and `fly-client-ip`, in that
 *   order (outermost edge first: behind Cloudflare → Fly, `fly-client-ip` is
 *   Cloudflare's edge, not the visitor). Canonicalized like `normalizeIp()`.
 * - **Location** — every field from ONE edge only: the first of Cloudflare
 *   (`cf-ipcountry`, `cf-ipcity`, `cf-region`, `cf-region-code`,
 *   `cf-postal-code`, `cf-iplatitude`, `cf-iplongitude`, `cf-timezone`) and
 *   Vercel (`x-vercel-ip-country`, `x-vercel-ip-country-region`,
 *   `x-vercel-ip-city`, `x-vercel-ip-postal-code`, `x-vercel-ip-latitude`,
 *   `x-vercel-ip-longitude`, `x-vercel-ip-timezone`) that sent any of them.
 *   Each value is validated like a provider's (`normalizeGeoFields()`):
 *   Cloudflare's `XX` (unknown) and `T1` (Tor) country codes yield no country.
 *
 * SECURITY: these are ordinary request headers. They are trustworthy only
 * when the edge that owns them sits in front of the app and overwrites them —
 * otherwise any client can send `cf-ipcountry: US`. Pass `options.sources`
 * naming only the edges you deploy behind, and never use the result for
 * access control (geo-blocking, sanctions, fraud decisions) without a
 * server-side lookup of an IP you trust.
 *
 * @param headers - The request headers: a Fetch `Headers` or a Node-style record (`req.headers`).
 * @param options - Which edges' headers to read.
 * @returns The client IP and/or location, or `null` when no recognized header carried a usable value.
 */
export const extractGeoFromHeaders = (
  headers: HeaderSource,
  options: ExtractGeoFromHeadersOptions = {},
): HeaderGeoLocation | null => {
  const sources = new Set(options.sources ?? ALL_SOURCES)
  const get: HeaderReader = (name) => readHeader(headers, name)

  let ip: string | undefined
  let geo: GeoFields | undefined
  if (sources.has('cloudflare')) {
    ip = normalizeIp(get('cf-connecting-ip'))
    geo = cloudflareGeo(get)
  }
  if (sources.has('vercel')) {
    ip ??= normalizeIp(get('x-vercel-forwarded-for')?.split(',')[0])
    geo ??= vercelGeo(get)
  }
  if (sources.has('fly')) {
    ip ??= normalizeIp(get('fly-client-ip'))
  }

  const location: HeaderGeoLocation = { ...(ip === undefined ? {} : { ip }), ...geo }
  return Object.keys(location).length > 0 ? location : null
}
