/**
 * SSRF guard helpers.
 *
 * Refuses requests to private, loopback, link-local, and other
 * non-routable IP ranges unless the caller explicitly opts in via
 * `allowPrivateNetworks: true` in {@link GetLinkPreviewOptions}.
 *
 * Two layers:
 *
 * - {@link isPrivateHost} / {@link isPrivateAddress} — synchronous
 *   classification of a hostname or IP literal. This is the fast path
 *   and catches `localhost`, RFC-1918 literals, `169.254.169.254`, etc.
 * - {@link isHostBlocked} / {@link hostResolvesToPrivate} — DNS-aware:
 *   they RESOLVE a hostname and reject it if any A/AAAA answer lands in a
 *   blocked range. This closes the classic DNS-rebinding / resolve-to-
 *   internal SSRF that a literal-only check cannot see (an attacker's
 *   public hostname whose A record points at `127.0.0.1`/metadata).
 *
 * The fetcher additionally pins the default fetch path to the validated
 * address via an undici dispatcher — see `fetcher.ts` — so there is no
 * validate-then-connect rebind window on that path.
 *
 * @module
 */

import { lookup } from 'node:dns/promises'
import net from 'node:net'

/**
 * Decide whether `hostname` is a private / loopback / link-local
 * literal (hostname or IP literal). Returns `true` if it should be
 * blocked.
 *
 * This is the synchronous fast path — it does NOT perform DNS lookups.
 * For DNS-resolving protection against a public hostname that resolves
 * to a private address, use {@link isHostBlocked} /
 * {@link hostResolvesToPrivate}, which the fetcher runs before every
 * outbound hop.
 *
 * @param hostname - Hostname or IP literal extracted from a URL.
 * @returns `true` if the hostname is a blocked literal.
 */
export function isPrivateHost(hostname: string): boolean {
  if (!hostname) return true
  const host = hostname.toLowerCase()

  if (host === 'localhost' || host.endsWith('.localhost')) return true
  if (host === 'broadcasthost') return true
  if (host.endsWith('.local')) return true
  if (host.endsWith('.internal')) return true
  if (host.endsWith('.intranet')) return true

  // IPv4 literal?
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
    return isPrivateIPv4(host)
  }

  // IPv6 literal? (may be wrapped in [...] in URL parsing)
  const stripped = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
  if (stripped.includes(':')) {
    return isPrivateIPv6(stripped)
  }

  return false
}

/**
 * Whether a dotted-quad IPv4 string falls in a non-routable range.
 *
 * Blocks: 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10 (CGNAT), 127.0.0.0/8,
 * 169.254.0.0/16 (link-local, incl. 169.254.169.254 metadata),
 * 172.16.0.0/12, 192.0.0.0/24, 192.168.0.0/16, 198.18.0.0/15
 * (benchmarking), 224.0.0.0/4 (multicast), 240.0.0.0/4 (reserved),
 * 255.255.255.255 (broadcast).
 *
 * @param ip - Dotted-quad IPv4 string.
 * @returns `true` if `ip` is private/loopback/link-local/reserved.
 */
export function isPrivateIPv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number.parseInt(p, 10))
  if (parts.length !== 4 || parts.some((p) => Number.isNaN(p) || p < 0 || p > 255)) {
    // Not a valid IPv4 literal — treat as private to be safe.
    return true
  }
  const [a, b] = parts as [number, number, number, number]

  if (a === 0) return true
  if (a === 10) return true
  if (a === 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 192 && b === 0) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 198 && (b === 18 || b === 19)) return true
  if (a >= 224) return true
  return false
}

/**
 * Parses an IPv6 literal (including `::` compression and trailing embedded IPv4)
 * into eight 16-bit numeric groups.
 *
 * @param raw - Raw IPv6 string.
 * @returns Eight 16-bit groups, or `null` when malformed.
 */
function parseIPv6Groups(raw: string): number[] | null {
  const clean = raw.replace(/%.*$/, '').toLowerCase()
  const halves = clean.split('::')
  if (halves.length > 2) return null
  const expandSide = (side: string): number[] | null => {
    if (!side) return []
    const tokens = side.split(':')
    const out: number[] = []
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i] ?? ''
      if (token.includes('.')) {
        if (i !== tokens.length - 1) return null
        const octets = token.split('.').map(Number)
        if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
          return null
        }
        out.push((octets[0] << 8) | octets[1])
        out.push((octets[2] << 8) | octets[3])
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return null
        out.push(Number.parseInt(token, 16))
      }
    }
    return out
  }
  const left = expandSide(halves[0] ?? '')
  const right = halves.length === 2 ? expandSide(halves[1] ?? '') : []
  if (!left || !right) return null
  if (halves.length === 1) return left.length === 8 ? left : null
  const missing = 8 - left.length - right.length
  if (missing < 0) return null
  return [...left, ...Array<number>(missing).fill(0), ...right]
}

/**
 * Formats the low 32 bits of an IPv6 address (groups 6 and 7) as dotted IPv4.
 *
 * @param g6 - Seventh 16-bit IPv6 group.
 * @param g7 - Eighth 16-bit IPv6 group.
 * @returns Dotted IPv4 address string.
 */
function ipv4FromLowGroups(g6: number, g7: number): string {
  return `${(g6 >> 8) & 0xff}.${g6 & 0xff}.${(g7 >> 8) & 0xff}.${g7 & 0xff}`
}

/**
 * Whether an IPv6 literal falls in a non-routable range. Blocks ::1, ::,
 * link-local (fe80::/10), unique-local (fc00::/7), transition/reserved ranges
 * (NAT64, 6to4, Teredo, ORCHID, discard, multicast, documentation), and
 * IPv4-mapped/translated private addresses in every representation.
 *
 * @param ip - IPv6 literal (without surrounding brackets).
 * @returns `true` if `ip` is private/loopback/link-local/reserved.
 */
export function isPrivateIPv6(ip: string): boolean {
  const groups = parseIPv6Groups(ip)
  if (!groups || groups.length !== 8) return true
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups
  const allZeroPrefix = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0
  if (allZeroPrefix && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) return true
  if (allZeroPrefix && g5 === 0xffff) return isPrivateIPv4(ipv4FromLowGroups(g6, g7))
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    return isPrivateIPv4(ipv4FromLowGroups(g6, g7))
  }
  if (allZeroPrefix && g5 === 0) return isPrivateIPv4(ipv4FromLowGroups(g6, g7))
  if (g0 === 0x0064 && g1 === 0xff9b) {
    if (g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
      return isPrivateIPv4(ipv4FromLowGroups(g6, g7))
    }
    if (g2 === 1) return true
  }
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true
  if (g0 === 0x2001 && g1 === 0) return true
  if (g0 === 0x2001 && g1 === 2 && g2 === 0) return true
  if (g0 === 0x2001 && ((g1 & 0xfff0) === 0x0010 || (g1 & 0xfff0) === 0x0020)) return true
  if (g0 === 0x2001 && g1 === 0x0db8) return true
  if (g0 === 0x2002) return true
  if ((g0 & 0xfe00) === 0xfc00) return true
  if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return true
  if ((g0 & 0xff00) === 0xff00) return true
  return false
}

/**
 * Whether a resolved IP literal (v4, v6, or IPv4-mapped v6) is
 * private/internal/metadata. Dispatches by address family.
 *
 * @param ip - IPv4 or IPv6 literal string (e.g. a DNS answer).
 * @returns `true` if `ip` is in a blocked range.
 */
export function isPrivateAddress(ip: string): boolean {
  return net.isIPv6(ip) ? isPrivateIPv6(ip) : isPrivateIPv4(ip)
}

/**
 * Whether `hostname` is an IP literal (v4 or v6, optionally bracketed).
 * Literal IPs are fully validated by {@link isPrivateHost} and need no
 * DNS resolution.
 *
 * @param hostname - Hostname extracted from a URL.
 * @returns `true` if `hostname` is an IP literal.
 */
export function isIpLiteral(hostname: string): boolean {
  const host = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
  return net.isIP(host) !== 0
}

/**
 * A resolved DNS record — the shape returned by node:dns/promises
 * `lookup(host, { all: true })`.
 */
export interface ResolvedAddress {
  /**
   * The resolved IP address literal (v4 or v6).
   */
  address: string

  /**
   * IP family — `4` or `6`.
   */
  family: number
}

/**
 * DNS resolver injected into {@link hostResolvesToPrivate} /
 * {@link isHostBlocked}. Defaults to node:dns/promises
 * `lookup(host, { all: true })`; overridable so unit tests can supply
 * deterministic answers without touching real DNS.
 *
 * @param hostname - Hostname to resolve.
 * @returns All A/AAAA records for the hostname.
 */
export type HostLookup = (hostname: string) => Promise<ResolvedAddress[]>

/**
 * Default DNS resolver — node:dns/promises `lookup` returning every
 * A/AAAA record.
 */
const defaultLookup: HostLookup = (hostname) => lookup(hostname, { all: true })

/**
 * Resolve `hostname` and return `true` if ANY A/AAAA answer is a
 * private/reserved/loopback/link-local/metadata address — the
 * DNS-rebinding / resolve-to-internal defense the literal
 * {@link isPrivateHost} check cannot provide.
 *
 * Fails CLOSED: an unresolvable or empty answer returns `true` (we
 * cannot prove the host is public, so we refuse it rather than hand an
 * unverified host to `fetch`).
 *
 * @param hostname - Hostname to resolve and classify.
 * @param dnsLookup - Injectable resolver (defaults to node:dns/promises).
 * @returns `true` if the host resolves to a blocked address (or fails to
 *   resolve).
 */
export async function hostResolvesToPrivate(
  hostname: string,
  dnsLookup: HostLookup = defaultLookup,
): Promise<boolean> {
  let records: ResolvedAddress[]
  try {
    records = await dnsLookup(hostname)
  } catch (_error) {
    // Unresolvable host: we cannot prove it is public. Fail closed —
    // refuse rather than hand an unverified host to fetch. The connect
    // would fail anyway; classifying it here keeps a DNS error from
    // being interpreted as "safe".
    return true
  }
  if (!records || records.length === 0) return true
  return records.some((record) => isPrivateAddress(record.address))
}

/**
 * DNS-aware host guard used before every outbound fetch hop. Returns
 * `true` (block) when the host is a known-private literal/name OR
 * resolves to a private address. Public IP literals short-circuit
 * without a DNS lookup (they are already fully validated by
 * {@link isPrivateHost}).
 *
 * @param hostname - Hostname extracted from the URL about to be fetched.
 * @param dnsLookup - Injectable resolver (defaults to node:dns/promises).
 * @returns `true` if the host must be blocked.
 */
export async function isHostBlocked(
  hostname: string,
  dnsLookup: HostLookup = defaultLookup,
): Promise<boolean> {
  if (isPrivateHost(hostname)) return true
  if (isIpLiteral(hostname)) return false
  return hostResolvesToPrivate(hostname, dnsLookup)
}
