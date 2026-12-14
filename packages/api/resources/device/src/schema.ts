/**
 * Device resource schema definitions using Zod.
 *
 * Types are automatically inferred from schemas using z.infer<>.
 *
 * @module
 */

import { isIP } from 'node:net'

import { z } from 'zod'

import { basePropsSchema } from '@molecule/api-resource/schema'

/**
 * Checks whether an IPv4 or IPv6 literal belongs to a loopback, private,
 * link-local, metadata, CGNAT, multicast, or reserved address range.
 *
 * @param ip - Raw or bracket-stripped IP address string.
 * @returns `true` if the IP must never be targeted by outbound Web Push.
 */
/**
 * Returns `true` when an IPv4 address belongs to a loopback, private, link-local,
 * CGNAT, documentation, benchmark, multicast, or reserved range.
 *
 * @param ip - IPv4 address string.
 * @returns Whether the IPv4 address must be rejected.
 */
function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true
  }
  const [a, b, c] = parts
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  )
}

/**
 * Parses an IPv6 literal (including `::` compression and trailing embedded IPv4)
 * into eight 16-bit numeric groups.
 *
 * @param raw - Raw IPv6 string.
 * @returns Eight 16-bit groups, or `null` when malformed.
 */
function parseIpv6Groups(raw: string): number[] | null {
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
 * Checks whether an IPv4 or IPv6 literal belongs to a loopback, private,
 * link-local, metadata, CGNAT, multicast, transition, or reserved address range.
 *
 * @param ip - Raw or bracket-stripped IP address string.
 * @returns `true` if the IP must never be targeted by outbound Web Push.
 */
function isPrivateOrReservedIp(ip: string): boolean {
  const bare = (ip.startsWith('[') && ip.endsWith(']') ? ip.slice(1, -1) : ip).replace(/%.*$/, '')
  const lower = bare.toLowerCase()
  const kind = isIP(lower)
  if (kind === 4) {
    return isPrivateOrReservedIpv4(lower)
  }
  if (kind === 6) {
    const groups = parseIpv6Groups(lower)
    if (!groups || groups.length !== 8) return true
    const [g0, g1, g2, g3, g4, g5, g6, g7] = groups
    const allZeroPrefix = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0
    if (allZeroPrefix && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) return true
    if (allZeroPrefix && g5 === 0xffff) return isPrivateOrReservedIpv4(ipv4FromLowGroups(g6, g7))
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
      return isPrivateOrReservedIpv4(ipv4FromLowGroups(g6, g7))
    }
    if (allZeroPrefix && g5 === 0) return isPrivateOrReservedIpv4(ipv4FromLowGroups(g6, g7))
    if (g0 === 0x0064 && g1 === 0xff9b) {
      if (g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
        return isPrivateOrReservedIpv4(ipv4FromLowGroups(g6, g7))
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
  return false
}

/**
 * Validates that a Web Push subscription endpoint is a public HTTPS URL and
 * cannot target localhost, private networks, or cloud metadata endpoints (SSRF).
 *
 * @param endpoint - Candidate Web Push endpoint URL.
 * @returns `true` if safe to store and send push notifications to.
 */
export function isSafeWebPushEndpoint(endpoint: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(endpoint)
  } catch (_error) {
    // Invalid URL syntax is rejected.
    return false
  }
  if (parsed.protocol !== 'https:') return false
  if (parsed.username || parsed.password) return false
  if (parsed.port && parsed.port !== '443') return false
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '')
  if (!host) return false
  const bareHost = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
  if (isIP(bareHost)) {
    return !isPrivateOrReservedIp(bareHost)
  }
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.home.arpa') ||
    !host.includes('.')
  ) {
    return false
  }
  return true
}

/**
 * Web Push subscription keys schema.
 */
export const pushSubscriptionKeysSchema = z.object({
  p256dh: z.string().max(256),
  auth: z.string().max(128),
})

/**
 * Web Push subscription schema.
 */
export const webPushSubscriptionSchema = z.object({
  endpoint: z
    .string()
    .max(2048)
    .refine(isSafeWebPushEndpoint, {
      message: 'Push subscription endpoint must be a public HTTPS URL.',
    })
    .optional(),
  keys: pushSubscriptionKeysSchema.optional(),
})

/**
 * FCM push subscription schema.
 */
export const fcmPushSubscriptionSchema = z.object({
  registrationId: z.string().max(4096),
  registrationType: z.literal('FCM'),
})

/**
 * APN push subscription schema.
 */
export const apnPushSubscriptionSchema = z.object({
  registrationId: z.string().max(4096),
})

/**
 * Combined push subscription schema (union of all types).
 *
 * The kinds that name their own fields come first. Every field of the Web Push
 * schema is optional, so tried first it read an FCM or an APN subscription as
 * an empty object.
 */
export const pushSubscriptionSchema = z
  .union([fcmPushSubscriptionSchema, apnPushSubscriptionSchema, webPushSubscriptionSchema])
  .nullable()
  .optional()

/**
 * The full schema for device props.
 */
export const propsSchema = basePropsSchema.extend({
  /**
   * The device owner's userId.
   */
  userId: z.string(),
  /**
   * The name of the device.
   */
  name: z.string().max(255).optional(),
  /**
   * The platform when pushing notifications.
   */
  pushPlatform: z.enum(['web', 'fcm', 'apn']).optional(),
  /**
   * The subscription data when pushing notifications.
   */
  pushSubscription: pushSubscriptionSchema,
  /**
   * True when the user has push notifications enabled.
   */
  hasPushSubscription: z.boolean().optional(),
})

/**
 * Full device record properties (userId, name, push platform/subscription, timestamps).
 */
export type Props = z.infer<typeof propsSchema>

/**
 * Web Push subscription type.
 */
export type PushSubscription = z.infer<typeof webPushSubscriptionSchema>

/**
 * FCM push subscription type.
 */
export type FCMPushSubscription = z.infer<typeof fcmPushSubscriptionSchema>

/**
 * APN push subscription type.
 */
export type APNPushSubscription = z.infer<typeof apnPushSubscriptionSchema>

/**
 * Schema for creating a device.
 */
export const createPropsSchema = propsSchema.pick({
  userId: true,
  name: true,
  pushPlatform: true,
  pushSubscription: true,
  hasPushSubscription: true,
})

/**
 * Fields required when registering a new device (userId, name, push subscription).
 */
export type CreateProps = z.infer<typeof createPropsSchema>

/**
 * Zod schema for updating a device (partial pick of name, push platform, push subscription).
 */
export const updatePropsSchema = propsSchema
  .pick({
    name: true,
    pushPlatform: true,
    pushSubscription: true,
    hasPushSubscription: true,
  })
  .partial()

/**
 * Updatable device fields (name, push platform, push subscription).
 */
export type UpdateProps = z.infer<typeof updatePropsSchema>

/**
 * Zod schema for push notification properties (device ID, platform, subscription).
 */
export const pushPropsSchema = z.object({
  id: z.string().uuid(),
  pushPlatform: z.enum(['web', 'fcm', 'apn']).optional(),
  pushSubscription: pushSubscriptionSchema,
})

/**
 * Push notification properties for a device (device ID, platform, subscription data).
 */
export type PushProps = z.infer<typeof pushPropsSchema>

/**
 * Re-export zod for convenience.
 */
export { z }
