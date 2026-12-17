/**
 * Type definitions for the IP geolocation core interface.
 *
 * @module
 */

/**
 * Where an IP address is, as far as a geolocation provider can tell.
 *
 * Every field but `ip` is optional: providers and plans differ in what they
 * know, and a field the provider could not determine is left OUT (never an
 * empty string or `0`). Locations are approximate — usually the city of the
 * network operator, not the user's street — so use them for defaults
 * (currency, language, time zone), analytics and fraud signals, never as
 * proof of where a person is.
 */
export interface IpGeoLocation {
  /**
   * The looked-up address in canonical form: IPv4 dotted-quad, or compressed
   * lowercase IPv6. An IPv4-mapped IPv6 address (`::ffff:203.0.113.7`) is
   * reported as its IPv4 address.
   */
  ip: string
  /** The country's English name (e.g. `'United States'`), derived from `countryCode`. */
  country?: string
  /** ISO 3166-1 alpha-2 country code, uppercase (e.g. `'US'`). */
  countryCode?: string
  /**
   * The region / state / province — its name when the source reports one
   * (e.g. `'California'`), otherwise its ISO 3166-2 subdivision code (e.g. `'CA'`).
   */
  region?: string
  /** The city name (e.g. `'Mountain View'`). */
  city?: string
  /** The postal / ZIP code of the area (e.g. `'94043'`). */
  postalCode?: string
  /** Approximate latitude in decimal degrees, `-90` … `90`. */
  latitude?: number
  /** Approximate longitude in decimal degrees, `-180` … `180`. */
  longitude?: number
  /**
   * IANA time zone identifier (e.g. `'America/Los_Angeles'`), validated
   * against the runtime's time zone database, so it is safe to pass straight
   * to `Intl.DateTimeFormat` / `toLocaleString({ timeZone })`.
   */
  timezone?: string
  /** The autonomous system number of the network, `AS`-prefixed (e.g. `'AS15169'`). */
  asn?: string
  /** The organization that operates the network (e.g. `'Google LLC'`). */
  org?: string
  /**
   * `true` when the address is a bogon: private (`10.0.0.0/8`, `192.168.0.0/16`,
   * `fc00::/7`, …), loopback, link-local, documentation, multicast or otherwise
   * reserved — an address no public internet host has, so it has no location.
   * Requests from your own network, a container bridge or a misconfigured
   * proxy look like this. Every other location field is absent when it is `true`.
   */
  isBogon?: boolean
}

/**
 * The location fields of an `IpGeoLocation` — everything but the address and
 * the bogon flag.
 */
export type GeoFields = Omit<IpGeoLocation, 'ip' | 'isBogon'>

/**
 * Location fields exactly as a vendor response or a request header reported
 * them, before validation. `normalizeGeoFields()` turns them into `GeoFields`.
 */
export interface RawGeoFields {
  /** An ISO 3166-1 alpha-2 country code in any case (e.g. `'us'`). */
  countryCode?: unknown
  /** A region name or ISO 3166-2 subdivision code. */
  region?: unknown
  /** A city name. */
  city?: unknown
  /** A postal / ZIP code. */
  postalCode?: unknown
  /** A latitude, as a number or a decimal string. */
  latitude?: unknown
  /** A longitude, as a number or a decimal string. */
  longitude?: unknown
  /** An IANA time zone identifier. */
  timezone?: unknown
  /** An autonomous system number, with or without the `AS` prefix, or as a number. */
  asn?: unknown
  /** The network operator's name. */
  org?: unknown
}

/**
 * IP geolocation provider interface. Each bond (IPinfo, …) implements it
 * against its vendor's lookup API.
 */
export interface IpGeolocationProvider {
  /** The provider's identifier (e.g. `'ipinfo'`). */
  readonly name: string

  /**
   * Looks up where an IP address is.
   *
   * RESOLVES `null` when `ip` is not an IPv4 / IPv6 address at all (an empty
   * string, `'unknown'`, `'203.0.113.7:4711'`, a whole `X-Forwarded-For`
   * list) — nothing is sent to the vendor for it. REJECTS when no answer could
   * be obtained: the provider is not configured, unreachable, out of quota, or
   * answered with an error.
   *
   * @param ip - The IPv4 or IPv6 address to look up.
   */
  lookup(ip: string): Promise<IpGeoLocation | null>

  /**
   * Looks up many IP addresses at once, in as few vendor requests as the
   * vendor allows. The result has one key per DISTINCT input string, exactly
   * as given, mapped to what `lookup()` would resolve for it.
   *
   * Optional: `lookupIpBatch()` falls back to one `lookup()` per distinct
   * address when a provider does not implement it.
   *
   * @param ips - The IPv4 / IPv6 addresses to look up.
   */
  lookupBatch?(ips: readonly string[]): Promise<Record<string, IpGeoLocation | null>>
}

/**
 * A request-headers object: a Fetch API `Headers` (Hono, Next.js, Remix,
 * Workers, `Request.headers`) or a plain record such as Node's
 * `IncomingHttpHeaders` (`req.headers` in Express, Fastify, NestJS).
 */
export type HeaderSource =
  | { get(name: string): string | null }
  | Readonly<Record<string, string | readonly string[] | undefined>>

/**
 * An edge network whose location headers `extractGeoFromHeaders()` reads.
 *
 * - `'cloudflare'` — `cf-connecting-ip`, `cf-ipcountry`, `cf-ipcity`,
 *   `cf-region`, `cf-region-code`, `cf-postal-code`, `cf-iplatitude`,
 *   `cf-iplongitude`, `cf-timezone` (all but `cf-connecting-ip` /
 *   `cf-ipcountry` need Cloudflare's "Add visitor location headers" managed
 *   transform).
 * - `'vercel'` — `x-vercel-forwarded-for`, `x-vercel-ip-country`,
 *   `x-vercel-ip-country-region`, `x-vercel-ip-city`,
 *   `x-vercel-ip-postal-code`, `x-vercel-ip-latitude`,
 *   `x-vercel-ip-longitude`, `x-vercel-ip-timezone`.
 * - `'fly'` — `fly-client-ip` (Fly.io adds no location headers).
 */
export type GeoHeaderSource = 'cloudflare' | 'vercel' | 'fly'

/**
 * Options for `extractGeoFromHeaders()`.
 */
export interface ExtractGeoFromHeadersOptions {
  /**
   * The edge networks whose headers to trust — ONLY the ones your app is
   * actually deployed behind. Defaults to all of them, which is right only
   * when every edge you might run behind overwrites its own headers. A header
   * from an edge you are not behind is whatever the client chose to send.
   */
  sources?: readonly GeoHeaderSource[]
}

/**
 * A location read from edge-proxy request headers. Headers carry no network
 * (`asn` / `org`) or bogon information, and `ip` is present only when a
 * client-IP header was sent.
 */
export type HeaderGeoLocation = Omit<IpGeoLocation, 'ip' | 'asn' | 'org' | 'isBogon'> & {
  /** The client IP the edge reported, in the same canonical form as `IpGeoLocation.ip`. */
  ip?: string
}
