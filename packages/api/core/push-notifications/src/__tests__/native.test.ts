/**
 * Tests for native push provider bonding and unified multi-platform device routing.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as ProviderModule from '../provider.js'
import type {
  DevicePushTarget,
  NativePushProvider,
  NotificationPayload,
  PushNotificationProvider,
  PushSubscription,
} from '../types.js'

const webSubscription: PushSubscription = {
  endpoint: 'https://fcm.googleapis.com/fcm/send/web-sub',
  keys: { p256dh: 'p256dh-key', auth: 'auth-key' },
}

const payload: NotificationPayload = {
  title: 'New message',
  options: { body: 'You have 1 unread email' },
}

const createWebProvider = (): PushNotificationProvider => ({
  configure: vi.fn(),
  send: vi.fn().mockResolvedValue({ statusCode: 201, headers: {}, body: '' }),
  sendMany: vi.fn().mockResolvedValue([]),
  generateVapidKeys: vi.fn().mockReturnValue({ publicKey: 'pub', privateKey: 'priv' }),
  getPublicKey: vi.fn().mockReturnValue('pub'),
})

const createNativeProvider = (platform: 'fcm' | 'apn'): NativePushProvider => ({
  platform,
  send: vi
    .fn()
    .mockResolvedValue({ statusCode: 200, headers: {}, body: '{"name":"projects/p/messages/1"}' }),
  sendMany: vi.fn().mockResolvedValue([]),
})

describe('native push providers and sendToDevices', () => {
  let mod: typeof ProviderModule

  beforeEach(async () => {
    vi.resetModules()
    mod = await import('../provider.js')
  })

  it('bonds native providers independently of the Web Push singleton', () => {
    const web = createWebProvider()
    const fcm = createNativeProvider('fcm')
    const apn = createNativeProvider('apn')

    expect(mod.hasNativeProvider('fcm')).toBe(false)
    expect(mod.hasNativeProvider('apn')).toBe(false)
    expect(mod.getNativeProvider('fcm')).toBeUndefined()
    expect(() => mod.requireNativeProvider('fcm')).toThrow(/platform 'fcm'/)

    mod.setProvider(web)
    mod.setNativeProvider('fcm', fcm)
    mod.setNativeProvider('apn', apn)

    expect(mod.getProvider()).toBe(web)
    expect(mod.getNativeProvider('fcm')).toBe(fcm)
    expect(mod.getNativeProvider('apn')).toBe(apn)
    expect(mod.hasNativeProvider('fcm')).toBe(true)
    expect(mod.hasNativeProvider('apn')).toBe(true)
    expect(mod.requireNativeProvider('fcm')).toBe(fcm)
    expect(mod.requireNativeProvider('apn')).toBe(apn)
  })

  it('extracts native tokens from registrationId, token, or string shapes', () => {
    expect(mod.extractNativeToken({ registrationId: 'fcm-tok-1', registrationType: 'FCM' })).toBe(
      'fcm-tok-1',
    )
    expect(mod.extractNativeToken({ registrationId: 'apn-tok-1' })).toBe('apn-tok-1')
    expect(mod.extractNativeToken({ token: 'tok-2' })).toBe('tok-2')
    expect(mod.extractNativeToken('  raw-tok  ')).toBe('raw-tok')
    expect(mod.extractNativeToken('   ')).toBeUndefined()
    expect(mod.extractNativeToken(null)).toBeUndefined()
    expect(mod.extractNativeToken({})).toBeUndefined()
  })

  it('resolves device platforms explicitly or by subscription shape', () => {
    expect(
      mod.resolveDevicePlatform({ pushPlatform: 'fcm', pushSubscription: { registrationId: 'a' } }),
    ).toBe('fcm')
    expect(
      mod.resolveDevicePlatform({ pushPlatform: 'apn', pushSubscription: { registrationId: 'a' } }),
    ).toBe('apn')
    expect(
      mod.resolveDevicePlatform({
        pushSubscription: { registrationId: 'a', registrationType: 'FCM' },
      }),
    ).toBe('fcm')
    expect(mod.resolveDevicePlatform({ pushSubscription: { registrationId: 'a' } })).toBe('apn')
    expect(mod.resolveDevicePlatform({ pushSubscription: webSubscription })).toBe('web')
  })

  it('routes sendToDevice across web, fcm, and apn providers with delivery options', async () => {
    const web = createWebProvider()
    const fcm = createNativeProvider('fcm')
    const apn = createNativeProvider('apn')
    mod.setProvider(web)
    mod.setNativeProvider('fcm', fcm)
    mod.setNativeProvider('apn', apn)

    const options = { ttl: 300, urgency: 'high' as const, topic: 'mail' }

    await mod.sendToDevice(
      { pushPlatform: 'web', pushSubscription: webSubscription },
      payload,
      options,
    )
    expect(web.send).toHaveBeenCalledWith(webSubscription, payload, options)

    await mod.sendToDevice(
      {
        pushPlatform: 'fcm',
        pushSubscription: { registrationId: 'fcm-token-123', registrationType: 'FCM' },
      },
      payload,
      options,
    )
    expect(fcm.send).toHaveBeenCalledWith('fcm-token-123', payload, options)

    await mod.sendToDevice(
      { pushPlatform: 'apn', pushSubscription: { registrationId: 'apn-token-456' } },
      payload,
      options,
    )
    expect(apn.send).toHaveBeenCalledWith('apn-token-456', payload, options)
  })

  it('rejects invalid subscriptions in sendToDevice', async () => {
    mod.setProvider(createWebProvider())
    mod.setNativeProvider('fcm', createNativeProvider('fcm'))

    await expect(
      mod.sendToDevice({ pushPlatform: 'web', pushSubscription: { endpoint: '' } }, payload),
    ).rejects.toThrow(/Invalid Web Push subscription/)

    await expect(
      mod.sendToDevice({ pushPlatform: 'fcm', pushSubscription: {} }, payload),
    ).rejects.toThrow(/Invalid FCM push subscription/)
  })

  it('fans out sendToDevices across mixed platforms and isolates dead-token 410 errors', async () => {
    const web = createWebProvider()
    const fcm = createNativeProvider('fcm')
    const deadError = Object.assign(new Error('UNREGISTERED'), { statusCode: 410 })
    vi.mocked(fcm.send).mockRejectedValueOnce(deadError)

    mod.setProvider(web)
    mod.setNativeProvider('fcm', fcm)

    const targets: DevicePushTarget[] = [
      { id: 'dev-web', pushPlatform: 'web', pushSubscription: webSubscription },
      {
        id: 'dev-android',
        pushPlatform: 'fcm',
        pushSubscription: { registrationId: 'dead-fcm-tok', registrationType: 'FCM' },
      },
      {
        id: 'dev-ios-unbonded',
        pushPlatform: 'apn',
        pushSubscription: { registrationId: 'apn-tok' },
      },
    ]

    const results = await mod.sendToDevices(targets, payload)

    expect(results).toHaveLength(3)
    expect(results[0].platform).toBe('web')
    expect(results[0].result?.statusCode).toBe(201)
    expect(results[0].error).toBeUndefined()

    expect(results[1].platform).toBe('fcm')
    expect(results[1].result).toBeUndefined()
    expect((results[1].error as { statusCode?: number })?.statusCode).toBe(410)

    expect(results[2].platform).toBe('apn')
    expect(results[2].error?.message).toMatch(/No native push notification provider bonded/)
  })

  it('prunes expired 404/410 push subscriptions without deleting authenticated device records', async () => {
    const fcm = createNativeProvider('fcm')
    const apn = createNativeProvider('apn')
    vi.mocked(fcm.send).mockRejectedValueOnce(
      Object.assign(new Error('UNREGISTERED'), { statusCode: 410 }),
    )
    vi.mocked(apn.send).mockRejectedValueOnce(
      Object.assign(new Error('INVALID_ARGUMENT'), { statusCode: 400 }),
    )

    mod.setNativeProvider('fcm', fcm)
    mod.setNativeProvider('apn', apn)

    const deviceRows = new Map<
      string,
      {
        id: string
        sessionActive: boolean
        hasPushSubscription: boolean
        pushSubscription: unknown
      }
    >([
      [
        'dev-1',
        {
          id: 'dev-1',
          sessionActive: true,
          hasPushSubscription: true,
          pushSubscription: { registrationId: 'expired-fcm-token', registrationType: 'FCM' },
        },
      ],
      [
        'dev-2',
        {
          id: 'dev-2',
          sessionActive: true,
          hasPushSubscription: true,
          pushSubscription: { registrationId: 'raw-apns-hex-token' },
        },
      ],
    ])

    const results = await mod.sendToDevices(
      [
        {
          id: 'dev-1',
          pushPlatform: 'fcm',
          pushSubscription: deviceRows.get('dev-1')!.pushSubscription,
        },
        {
          id: 'dev-2',
          pushPlatform: 'apn',
          pushSubscription: deviceRows.get('dev-2')!.pushSubscription,
        },
      ],
      payload,
    )

    for (const entry of results) {
      const code = (entry.error as { statusCode?: number } | undefined)?.statusCode
      if ((code === 404 || code === 410) && entry.target.id) {
        const row = deviceRows.get(entry.target.id)!
        row.pushSubscription = null
        row.hasPushSubscription = false
      }
    }

    // Expired FCM subscription cleared while authenticated device session stays active.
    expect(deviceRows.get('dev-1')?.sessionActive).toBe(true)
    expect(deviceRows.get('dev-1')?.hasPushSubscription).toBe(false)
    expect(deviceRows.get('dev-1')?.pushSubscription).toBeNull()
    // Non-404/410 failure (e.g. raw APNs token rejected with 400) does not silently delete device.
    expect(deviceRows.get('dev-2')?.sessionActive).toBe(true)
    expect(deviceRows.get('dev-2')?.hasPushSubscription).toBe(true)
  })
})
