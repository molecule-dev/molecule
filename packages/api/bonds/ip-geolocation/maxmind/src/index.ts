/**
 * MaxMind GeoIP2 / GeoLite2 IP geolocation provider for molecule.dev.
 *
 * @see https://dev.maxmind.com/geoip/docs/web-services
 *
 * @example
 * ```typescript
 * import { lookupIp, lookupIpBatch, setProvider } from '@molecule/api-ip-geolocation'
 * import { createProvider, provider } from '@molecule/api-ip-geolocation-maxmind'
 *
 * // Bond MaxMind once at startup (reads MAXMIND_ACCOUNT_ID / MAXMIND_LICENSE_KEY on each lookup).
 * setProvider(provider)
 * // …or with your own settings:
 * // setProvider(createProvider({ endpoint: 'insights', locales: ['de'], bogons: 'null' }))
 *
 * const location = await lookupIp('8.8.8.8')
 * // → { ip: '8.8.8.8', country: 'United States', countryCode: 'US', latitude: 37.751,
 * //     longitude: -97.822, timezone: 'America/Chicago', asn: 'AS15169', org: 'GOOGLE',
 * //     isBogon: false }
 *
 * await lookupIp('192.168.1.10') // → { ip: '192.168.1.10', isBogon: true } — no request, no credits
 * await lookupIp('not-an-ip') // → null — no request
 *
 * // MaxMind takes one address per request: one lookup per distinct address,
 * // 8 at a time; cached, bogon and malformed ones are not sent.
 * const byIp = await lookupIpBatch(['8.8.8.8', '1.1.1.1', '10.0.0.1'])
 * ```
 * @remarks
 * - **Zero dependencies — talks to MaxMind's REST web services with the
 *   runtime's global `fetch`**: `GET <base>/geoip/v2.1/<endpoint>/<ip>` with
 *   HTTP Basic credentials (`MAXMIND_ACCOUNT_ID:MAXMIND_LICENSE_KEY`, in the
 *   `Authorization` header, never the URL), redirects refused, and a 10 s
 *   timeout.
 * - **Configuration is lazy and env-driven**, read on EACH lookup — never at
 *   import time: `MAXMIND_ACCOUNT_ID` (required, numeric),
 *   `MAXMIND_LICENSE_KEY` (required), `MAXMIND_ENDPOINT` (optional: `city`
 *   (default), `country` or `insights`) and `MAXMIND_BASE_URL` (optional:
 *   `https://geoip.maxmind.com` (default, GeoIP2), `https://geolite.info`
 *   (free GeoLite2), `https://sandbox.maxmind.com`, or an egress proxy).
 *   EVERY lookup — even one answered locally — throws a tagged config-missing
 *   error (clean 503 / `config.notConfigured`) naming the unset credential,
 *   and a plain error for a malformed setting, so a bad configuration surfaces
 *   in development, where every address is loopback.
 * - **GeoLite2 has no Insights service.** `insights` with
 *   `MAXMIND_BASE_URL=https://geolite.info` fails on the first lookup with an
 *   error naming both settings, instead of a 404 from MaxMind.
 * - **Input is validated before any URL is built.** The address is
 *   canonicalized with the core's `normalizeIp()` and checked again with
 *   `node:net`'s `isIP()` right where it enters the URL, so a value such as
 *   `'me'` (MaxMind's "the caller's own address"), `'../insights/8.8.8.8'` or
 *   `'8.8.8.8?x=1'` can never reach another endpoint. Anything that is not
 *   exactly one address resolves `null` without a request.
 * - **Bogons cost nothing.** Private, loopback, link-local, CGNAT,
 *   documentation and reserved addresses (`isBogonIp()`) resolve
 *   `{ ip, isBogon: true }` locally — or `null` with
 *   `createProvider({ bogons: 'null' })`. An address MaxMind itself rejects
 *   as reserved (`IP_ADDRESS_RESERVED`) is treated the same way.
 * - **An address MaxMind has no data for** (`IP_ADDRESS_NOT_FOUND`) resolves
 *   `{ ip, isBogon: false }` — a public address with no known location — and
 *   is cached like any answer. Every other answer has `isBogon: false`.
 * - **Answers are cached in memory** (per provider instance, so per process):
 *   10,000 addresses for one hour by default, least recently used evicted
 *   first, keyed by service and address; concurrent lookups of one address
 *   share a single request. Failures are never cached. Tune with
 *   `createProvider({ cache })`, turn off with `cache: false`, and empty with
 *   `provider.clearCache()`.
 * - **Field mapping:** `country.iso_code` → `countryCode` (and the English
 *   `country` name); the first `subdivisions[]` entry's name (else its
 *   `iso_code`) → `region`; `city.names` → `city`; `postal.code` →
 *   `postalCode`; `location.latitude` / `longitude`; `location.time_zone` →
 *   `timezone`; `traits.autonomous_system_number` → `asn`; and
 *   `traits.autonomous_system_organization` (else `organization`, else `isp`)
 *   → `org`. `region` and `city` use the first of
 *   `createProvider({ locales })` MaxMind has a name in, then English. The
 *   `country` service fills only the country (and, where your plan has them,
 *   network traits); fields your service or plan lacks are absent. For
 *   Insights-only data (anonymizer flags, user type, confidence), call
 *   `fetchMaxMind(ip, { endpoint: 'insights' })` and read the raw record.
 * - **No answer throws `MaxMindApiError`** — invalid credentials (401),
 *   no credits left (402), a service the account may not use (403), any other
 *   non-2xx, a network failure, a timeout, or a body that is not a JSON
 *   object — carrying `status`, MaxMind's error `code` and `body`, after
 *   reporting the class through `trackBondFailure`. Its message holds the
 *   status and code only (MaxMind's text can quote the address). It is
 *   deliberately NOT tagged with `statusCode` / `errorKey`, so the API
 *   middleware returns its generic 500 instead of echoing MaxMind's status.
 * - **Credits:** each address sent spends a query from your MaxMind account
 *   (GeoLite2 has a daily limit). Bogons, malformed input and cache hits are
 *   never sent. `lookupIpBatch()` starts no new lookup once one has failed.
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
