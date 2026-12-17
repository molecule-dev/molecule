/**
 * IP address geolocation core interface for molecule.dev.
 *
 * Defines the standard interface for server-side IP geolocation providers
 * (IPinfo, …): given a client IP, where is it — country, region, city,
 * coordinates, time zone, network. Bond a concrete provider such as
 * `@molecule/api-ip-geolocation-ipinfo` with `setProvider()`, then call
 * `lookupIp()` / `lookupIpBatch()`. Behind Cloudflare, Vercel or Fly.io,
 * `extractGeoFromHeaders()` reads the location the edge already attached to
 * the request, with no lookup at all.
 *
 * @example
 * ```typescript
 * import {
 *   extractGeoFromHeaders,
 *   lookupIp,
 *   lookupIpBatch,
 *   setProvider,
 * } from '@molecule/api-ip-geolocation'
 * import { provider } from '@molecule/api-ip-geolocation-ipinfo'
 *
 * // Bond a provider once at startup.
 * setProvider(provider)
 *
 * // In a request handler. With Express, `req.ip` is the client's address once
 * // `app.set('trust proxy', …)` names your proxies.
 * export const visitorTimeZone = async (req: {
 *   ip?: string
 *   headers: Record<string, string | string[] | undefined>
 * }): Promise<string | undefined> => {
 *   // Behind Cloudflare: free, instant, no quota — but spoofable unless the app
 *   // is ONLY reachable through Cloudflare. Name the edges you deploy behind.
 *   const edge = extractGeoFromHeaders(req.headers, { sources: ['cloudflare'] })
 *   if (edge?.timezone) return edge.timezone
 *
 *   // Otherwise ask the provider. Location is an enrichment: carry on without it.
 *   const location = await lookupIp(req.ip ?? '').catch(() => null)
 *   // e.g. { ip: '8.8.8.8', country: 'United States', countryCode: 'US',
 *   //        region: 'California', city: 'Mountain View', timezone: 'America/Los_Angeles', … }
 *   return location?.isBogon ? undefined : location?.timezone
 * }
 *
 * // Many addresses at once (one vendor request per 1,000 with IPinfo).
 * const byIp = await lookupIpBatch(['8.8.8.8', '1.1.1.1'])
 * console.log(byIp['1.1.1.1']?.city)
 * ```
 * @remarks
 * - **Look up the CLIENT's IP, not your proxy's.** Behind a load balancer or
 *   CDN the socket address is the proxy. Configure your framework to trust it
 *   (Express `app.set('trust proxy', …)`, Fastify `trustProxy`) and pass
 *   `req.ip`, or take `extractGeoFromHeaders(headers).ip` behind
 *   Cloudflare / Vercel / Fly. Never pass a raw `X-Forwarded-For` value — it
 *   is a comma-separated list any client can prepend to, and it resolves
 *   `null` here because it is not one IP address.
 * - **Three outcomes, three meanings.** `null`: the input is not an IP
 *   address (nothing was sent to the vendor). `{ ip, isBogon: true }`: a
 *   private / loopback / reserved address — every request in local
 *   development, and in production a sign the app reads the proxy's address.
 *   A location: the vendor's answer; any field it could not determine is
 *   ABSENT, never `''` or `0`. Bonds can be configured to resolve bogons as
 *   `null` instead.
 * - **A failed lookup REJECTS** (provider not configured, unreachable, out of
 *   quota). Location is usually an enrichment, so catch it and carry on
 *   without one (`.catch(() => null)`) — but where location gates access
 *   (geo-blocking, sanctions screening), a rejection or a missing
 *   `countryCode` must DENY, never allow.
 * - **Locations are approximate** — typically the network operator's city —
 *   and VPNs, proxies and mobile carriers move them. Use them for defaults
 *   (currency, language, time zone), analytics and fraud signals, and let
 *   users override anything they see.
 * - **The client IP is personal data** in most privacy regimes. Do not log it
 *   next to the location without a reason; store the coarse fields you need
 *   (country, region) rather than the address.
 * - **Field formats are the same for every bond:** `countryCode` is uppercase
 *   ISO 3166-1 alpha-2 and `country` its English name (localize with
 *   `new Intl.DisplayNames([locale], { type: 'region' }).of(countryCode)`);
 *   `timezone` is a validated IANA identifier, safe for `Intl.DateTimeFormat`;
 *   `latitude` / `longitude` are present together or not at all; `asn` is
 *   `AS`-prefixed. Bonds build fields with `normalizeGeoFields()` to keep it so.
 * - **`ip` is canonical:** IPv4 dotted-quad, or compressed lowercase IPv6; an
 *   IPv4-mapped address (`::ffff:203.0.113.7`, how Node reports IPv4 clients
 *   on a dual-stack socket) becomes its IPv4 address. `normalizeIp()` and
 *   `isBogonIp()` are exported for code that needs the same rules.
 * - **`extractGeoFromHeaders()` trusts request headers.** They are safe only
 *   when the edge that owns them fronts the app and overwrites them; anywhere
 *   else a client can send `cf-ipcountry: US`. Pass `{ sources: [...] }` with
 *   only your edges, and never base access control on it.
 * - **`lookupIpBatch()` keys results by the input strings exactly as given**
 *   (duplicates collapse to one key), so look each result up with the same
 *   string you passed in. A provider without a batch endpoint is called once
 *   per distinct address, at most `FALLBACK_BATCH_CONCURRENCY` at a time.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './fields.js'
export * from './headers.js'
export * from './ip.js'
export * from './provider.js'
export * from './types.js'
