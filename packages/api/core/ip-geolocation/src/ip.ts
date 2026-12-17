/**
 * IP address helpers shared by every IP geolocation bond: strict parsing to
 * one canonical form, and bogon (non-public address) detection.
 *
 * @module
 */

import { BlockList, isIP } from 'node:net'

/** The longest textual IP address: a full IPv6 address with an IPv4 tail. */
const MAX_IP_LENGTH = 45

/** An IPv4-mapped IPv6 address in the WHATWG URL serializer's canonical form. */
const IPV4_MAPPED = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/

/**
 * Converts two 16-bit groups to IPv4 dotted-quad notation.
 * @param high - The group holding the first two octets.
 * @param low - The group holding the last two octets.
 * @returns The dotted-quad address.
 */
const toIpv4 = (high: number, low: number): string =>
  `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`

/**
 * Parses a value as an IPv4 or IPv6 address and returns it in canonical form,
 * or `undefined` when it is not exactly one address.
 *
 * Accepted: a dotted-quad IPv4 address, or an IPv6 address in any valid
 * notation, with surrounding whitespace ignored. The result is the IPv4
 * address as given, or the IPv6 address compressed and lowercased
 * (`2001:DB8:0:0::1` → `2001:db8::1`); an IPv4-mapped IPv6 address
 * (`::ffff:203.0.113.7`, as Node reports IPv4 clients on a dual-stack socket)
 * becomes its IPv4 address. Rejected: anything else — a port
 * (`203.0.113.7:4711`), brackets (`[::1]`), an IPv6 zone (`fe80::1%eth0`), a
 * CIDR, a comma-separated `X-Forwarded-For` list, a hostname, a non-string.
 *
 * The canonical form is safe to put in a URL path: it holds only hex digits,
 * dots and colons.
 *
 * @param value - The candidate address (e.g. `req.ip`, a header value).
 * @returns The canonical address, or `undefined` when `value` is not one IP address.
 */
export const normalizeIp = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > MAX_IP_LENGTH) return undefined

  const family = isIP(trimmed)
  if (family === 4) return trimmed
  // `isIP` accepts a zone suffix (`fe80::1%eth0`); a zone names an interface
  // on ONE host, never an internet address, so it is rejected here.
  if (family !== 6 || trimmed.includes('%')) return undefined

  const canonical = new URL(`http://[${trimmed}]`).hostname.slice(1, -1)
  const mapped = IPV4_MAPPED.exec(canonical)
  if (mapped) return toIpv4(Number.parseInt(mapped[1], 16), Number.parseInt(mapped[2], 16))
  return canonical
}

/** IPv4 bogon ranges (non-public addresses), as `[network, prefix]`. */
const IPV4_BOGONS: readonly (readonly [string, number])[] = [
  ['0.0.0.0', 8], // "this" network
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // documentation (TEST-NET-1)
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation (TEST-NET-2)
  ['203.0.113.0', 24], // documentation (TEST-NET-3)
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, including 255.255.255.255 broadcast
]

/** IPv6 bogon ranges, as `[network, prefix]`. */
const IPV6_BOGONS: readonly (readonly [string, number])[] = [
  ['::', 96], // unspecified, loopback, and deprecated IPv4-compatible addresses
  ['64:ff9b:1::', 48], // local-use IPv4/IPv6 translation
  ['100::', 64], // discard-only
  ['2001:10::', 28], // ORCHID
  ['2001:db8::', 32], // documentation
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['fec0::', 10], // site-local (deprecated)
  ['ff00::', 8], // multicast
]

let bogonList: BlockList | undefined

/**
 * Builds the bogon block list on first use.
 * @returns The shared block list holding every IPv4 and IPv6 bogon range.
 */
const bogons = (): BlockList => {
  if (!bogonList) {
    const list = new BlockList()
    for (const [network, prefix] of IPV4_BOGONS) list.addSubnet(network, prefix, 'ipv4')
    for (const [network, prefix] of IPV6_BOGONS) list.addSubnet(network, prefix, 'ipv6')
    bogonList = list
  }
  return bogonList
}

/**
 * Expands a canonical (compressed, lowercase, hex-only) IPv6 address to its
 * eight 16-bit groups.
 * @param canonical - The address as `normalizeIp()` returns it.
 * @returns The eight groups.
 */
const ipv6Groups = (canonical: string): number[] => {
  const parse = (part: string): number[] =>
    part === '' ? [] : part.split(':').map((group) => Number.parseInt(group, 16))
  const [head, tail] = canonical.split('::')
  if (tail === undefined) return parse(head)
  const left = parse(head)
  const right = parse(tail)
  return [...left, ...Array<number>(8 - left.length - right.length).fill(0), ...right]
}

/**
 * Returns the IPv4 address an IPv6 transition address carries: the relay of a
 * 6to4 address (`2002::/16`), the server of a Teredo address (`2001::/32`),
 * or the target of a well-known-prefix NAT64 address (`64:ff9b::/96`).
 * @param groups - The IPv6 address's eight groups.
 * @returns The embedded IPv4 address, or `undefined` for any other IPv6 address.
 */
const embeddedIpv4 = (groups: readonly number[]): string | undefined => {
  if (groups[0] === 0x2002) return toIpv4(groups[1], groups[2])
  if (groups[0] === 0x2001 && groups[1] === 0) return toIpv4(groups[2], groups[3])
  if (groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0)) {
    return toIpv4(groups[6], groups[7])
  }
  return undefined
}

/**
 * Whether an address is a bogon: private, loopback, link-local, carrier-grade
 * NAT, documentation, benchmarking, multicast or otherwise reserved — an
 * address no public internet host has, so no provider can locate it. IPv6
 * transition addresses (6to4, Teredo, NAT64) that carry an IPv4 bogon are
 * bogons too.
 *
 * Bonds answer these locally instead of spending vendor quota. In
 * development every request comes from a bogon (`127.0.0.1`, `::1`, a
 * Docker bridge), and in production a bogon client IP usually means the app
 * reads the proxy's address instead of the client's.
 *
 * @param ip - The address to classify, in any notation `normalizeIp()` accepts.
 * @returns `true` for a bogon; `false` for a public address or a value that is not an IP address.
 */
export const isBogonIp = (ip: string): boolean => {
  const canonical = normalizeIp(ip)
  if (canonical === undefined) return false
  if (isIP(canonical) === 4) return bogons().check(canonical, 'ipv4')
  if (bogons().check(canonical, 'ipv6')) return true
  const carried = embeddedIpv4(ipv6Groups(canonical))
  return carried !== undefined && bogons().check(carried, 'ipv4')
}
