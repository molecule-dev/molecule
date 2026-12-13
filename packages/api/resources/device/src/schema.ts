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
function isPrivateOrReservedIp(ip: string): boolean {
  const bare = ip.startsWith('[') && ip.endsWith(']') ? ip.slice(1, -1) : ip
  const lower = bare.toLowerCase()
  const kind = isIP(lower)
  if (kind === 4) {
    const parts = lower.split('.').map(Number)
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return true
    }
    const [a, b] = parts
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    )
  }
  if (kind === 6) {
    if (lower === '::' || lower === '::1') return true
    if (lower.startsWith('::ffff:')) {
      const mapped = lower.slice('::ffff:'.length)
      if (isIP(mapped) === 4) return isPrivateOrReservedIp(mapped)
      // Hex IPv4-mapped form produced by WHATWG URL parser, e.g. `::ffff:7f00:1`.
      const hexParts = mapped.split(':')
      if (hexParts.length === 2) {
        const hi = Number.parseInt(hexParts[0], 16)
        const lo = Number.parseInt(hexParts[1], 16)
        if (Number.isFinite(hi) && Number.isFinite(lo)) {
          return isPrivateOrReservedIp(
            `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`,
          )
        }
      }
      return true
    }
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true
    if (/^fe[89ab]/.test(lower)) return true
    if (lower.startsWith('ff')) return true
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
  p256dh: z.string(),
  auth: z.string(),
})

/**
 * Web Push subscription schema.
 */
export const webPushSubscriptionSchema = z.object({
  endpoint: z
    .string()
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
  registrationId: z.string(),
  registrationType: z.literal('FCM'),
})

/**
 * APN push subscription schema.
 */
export const apnPushSubscriptionSchema = z.object({
  registrationId: z.string(),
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
  name: z.string().optional(),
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
