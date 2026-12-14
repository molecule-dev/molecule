import { lookup as dnsLookup } from 'node:dns'
import net from 'node:net'

import { Agent } from 'undici'

/** True for an IPv4 address in any private/loopback/link-local/CGNAT/reserved range. */
export function isPrivateIPv4(ip: string): boolean {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true
  const [a, b, c] = parts as [number, number, number, number]
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) || // link-local incl. cloud metadata 169.254.169.254
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) || // IETF protocol / TEST-NET-1
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) || // CGNAT
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    (a === 198 && b === 51 && c === 100) || // TEST-NET-2
    (a === 203 && b === 0 && c === 113) || // TEST-NET-3
    a >= 224 // multicast / reserved
  )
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

/** True for an IPv6 loopback/unspecified/unique-local/link-local/transition/reserved (or mapped-private v4). */
export function isPrivateIPv6(ip: string): boolean {
  const groups = parseIPv6Groups(ip)
  // Fail closed on any malformed IPv6 literal so unparseable addresses can never slip through as public.
  if (!groups || groups.length !== 8) return true
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups
  const allZeroPrefix = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0
  // ::/128 (unspecified) and ::1/128 (loopback)
  if (allZeroPrefix && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) return true
  // ::ffff:0:0/96 (IPv4-mapped IPv6, both dotted and WHATWG-normalized hex forms)
  if (allZeroPrefix && g5 === 0xffff) return isPrivateIPv4(ipv4FromLowGroups(g6, g7))
  // ::ffff:0:0:0/96 (SIIT IPv4-translated IPv6, RFC 2765)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    return isPrivateIPv4(ipv4FromLowGroups(g6, g7))
  }
  // ::/96 (deprecated IPv4-compatible IPv6)
  if (allZeroPrefix && g5 === 0) return isPrivateIPv4(ipv4FromLowGroups(g6, g7))
  // 64:ff9b::/96 and 64:ff9b:1::/48 (NAT64)
  if (g0 === 0x0064 && g1 === 0xff9b) {
    if (g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
      return isPrivateIPv4(ipv4FromLowGroups(g6, g7))
    }
    if (g2 === 1) return true
  }
  // 100::/64 (discard)
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true
  // 2001::/32 (Teredo), 2001:2::/48 (benchmark), 2001:10::/28 & 2001:20::/28 (ORCHID), 2001:db8::/32 (docs)
  if (g0 === 0x2001 && g1 === 0) return true
  if (g0 === 0x2001 && g1 === 2 && g2 === 0) return true
  if (g0 === 0x2001 && ((g1 & 0xfff0) === 0x0010 || (g1 & 0xfff0) === 0x0020)) return true
  if (g0 === 0x2001 && g1 === 0x0db8) return true
  // 2002::/16 (6to4)
  if (g0 === 0x2002) return true
  // fc00::/7 (ULA)
  if ((g0 & 0xfe00) === 0xfc00) return true
  // fe80::/10 (link-local) and fec0::/10 (site-local)
  if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return true
  // ff00::/8 (multicast)
  if ((g0 & 0xff00) === 0xff00) return true
  return false
}

/** True if `ip` (a literal IPv4/IPv6 string) is private/internal/metadata. */
export function isPrivateAddress(ip: string): boolean {
  return net.isIPv6(ip) ? isPrivateIPv6(ip) : isPrivateIPv4(ip)
}

/**
 * A shared undici dispatcher whose connect-time DNS lookup refuses any host that
 * resolves to a private/internal/metadata address. Validation happens in the SAME
 * resolution undici uses to open the socket, so there is NO validate-then-connect
 * TOCTOU / DNS-rebinding window (the flaw a separate pre-fetch `dns.lookup` has —
 * the host could rebind to 169.254.169.254 between the check and the connect).
 */
const ssrfSafeAgent = new Agent({
  connect: {
    lookup(hostname, options, callback): void {
      dnsLookup(hostname, { ...(options ?? {}), all: true, verbatim: true }, (err, addresses) => {
        if (err) {
          callback(err, '', 0)
          return
        }
        const list = (Array.isArray(addresses) ? addresses : [addresses]) as Array<{
          address: string
          family: number
        }>
        for (const a of list) {
          if (isPrivateAddress(a.address)) {
            callback(new Error('Refusing to connect to a private/internal address (SSRF)'), '', 0)
            return
          }
        }
        if (options && (options as { all?: boolean }).all) callback(null, list as never, 0)
        else callback(null, list[0].address, list[0].family)
      })
    },
  },
})

/**
 * SSRF-safe replacement for `fetch` when the URL is (or derives from) untrusted input.
 * Only http(s) is allowed; the connection is pinned away from private/internal/metadata
 * addresses (both IP-literal hosts — checked synchronously since they skip DNS — and
 * hostnames — validated inside the connect lookup). Redirects are not auto-followed so
 * a 3xx cannot rebind to an internal host.
 *
 * @param rawUrl - The (untrusted) URL to fetch.
 * @param init - Standard fetch init.
 * @returns The fetch Response.
 */
export async function safeFetch(rawUrl: string, init?: RequestInit): Promise<Response> {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch (error) {
    throw new Error('Invalid URL', { cause: error })
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Only http(s) URLs are allowed')
  }
  // IP-literal hosts skip DNS (connect.lookup is never called), so check them here.
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (net.isIP(host) && isPrivateAddress(host)) {
    throw new Error('URL targets a private/internal address (blocked)')
  }
  return fetch(url, {
    ...init,
    redirect: 'manual',
    dispatcher: ssrfSafeAgent,
  } as RequestInit & { dispatcher: Agent })
}
