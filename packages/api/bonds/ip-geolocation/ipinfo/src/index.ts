/**
 * IPinfo IP geolocation provider for molecule.dev.
 *
 * @see https://ipinfo.io/developers
 *
 * @example
 * ```typescript
 * import { lookupIp, lookupIpBatch, setProvider } from '@molecule/api-ip-geolocation'
 * import { createProvider, provider } from '@molecule/api-ip-geolocation-ipinfo'
 *
 * // Bond IPinfo once at startup (reads IPINFO_TOKEN on each lookup).
 * setProvider(provider)
 * // …or with your own settings:
 * // setProvider(createProvider({ bogons: 'null', cache: { maxEntries: 50_000, ttlMs: 6 * 3_600_000 } }))
 *
 * const location = await lookupIp('8.8.8.8')
 * // → { ip: '8.8.8.8', country: 'United States', countryCode: 'US', region: 'California',
 * //     city: 'Mountain View', postalCode: '94043', latitude: 37.4056, longitude: -122.0775,
 * //     timezone: 'America/Los_Angeles', asn: 'AS15169', org: 'Google LLC', isBogon: false }
 *
 * await lookupIp('192.168.1.10') // → { ip: '192.168.1.10', isBogon: true } — no request, no quota
 * await lookupIp('not-an-ip') // → null — no request
 *
 * // One POST /batch per 1,000 distinct addresses; cached and bogon ones are not sent.
 * const byIp = await lookupIpBatch(['8.8.8.8', '1.1.1.1', '10.0.0.1'])
 * ```
 * @remarks
 * - **Zero dependencies — talks to IPinfo's REST API with the runtime's
 *   global `fetch`**: `GET https://ipinfo.io/<ip>` for one address and
 *   `POST https://ipinfo.io/batch` for many, with the token in an
 *   `Authorization: Bearer` header (never the URL), redirects refused, and a
 *   10 s (single) / 30 s (batch) timeout.
 * - **Configuration is lazy and env-driven**: `IPINFO_TOKEN` (required) and
 *   `IPINFO_BASE_URL` (optional; an egress proxy or test double) are read on
 *   EACH lookup — never at import time. EVERY lookup throws a tagged
 *   config-missing error (clean 503 / `config.notConfigured`) naming
 *   `IPINFO_TOKEN` while it is unset — even one answered locally — so a
 *   missing token surfaces in development, where every address is loopback.
 * - **Input is validated before any URL is built.** The address is
 *   canonicalized with the core's `normalizeIp()` and checked again with
 *   `node:net`'s `isIP()` right where it enters the request, so a value such
 *   as `'../me'`, `'8.8.8.8?token=…'` or `'8.8.8.8/org'` can never reach
 *   another IPinfo endpoint. Anything that is not exactly one address
 *   resolves `null` without a request.
 * - **Bogons cost nothing.** Private, loopback, link-local, CGNAT,
 *   documentation and reserved addresses (`isBogonIp()`) resolve
 *   `{ ip, isBogon: true }` locally — or `null` with
 *   `createProvider({ bogons: 'null' })`. A record IPinfo itself marks
 *   `bogon` is treated the same way. Every other answer has `isBogon: false`.
 * - **Answers are cached in memory** (per provider instance, so per process):
 *   10,000 addresses for one hour by default, least recently used evicted
 *   first; concurrent lookups of one address share a single request. Only
 *   successful answers are cached. Tune with `createProvider({ cache })`,
 *   turn off with `cache: false`, and empty with `provider.clearCache()`.
 * - **Field mapping:** IPinfo's `country` code → `countryCode` (and the
 *   English `country` name), `region`, `city`, `postal` → `postalCode`,
 *   `loc` → `latitude` / `longitude`, `timezone`, and `org`
 *   (`'AS15169 Google LLC'`) → `asn` + `org`. Fields your plan does not
 *   include, or that IPinfo sent malformed, are absent.
 * - **No answer throws `IpinfoApiError`** — an invalid token (401/403), an
 *   exhausted quota or rate limit (429), any other non-2xx, a network failure,
 *   a timeout, or a body that is not a JSON object — carrying `status`,
 *   IPinfo's error `title` and `body`, after reporting the class through
 *   `trackBondFailure`. It is deliberately NOT tagged with `statusCode` /
 *   `errorKey`, so the API middleware returns its generic 500 instead of
 *   echoing IPinfo's status. A batch fails as a whole; addresses from earlier
 *   chunks stay cached, so a retry costs less.
 * - **A batch entry IPinfo could not answer** (missing from the response, or
 *   an `{ error }` entry) resolves `null` for that address and is reported
 *   through `trackBondFailure`; the rest of the batch is returned.
 * - **Quota:** each address sent counts against your IPinfo plan, batched or
 *   not. Bogons, malformed input and cache hits are never sent.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './cache.js'
export * from './client.js'
export * from './location.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'
