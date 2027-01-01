/**
 * Tests for `@molecule/app-push-capacitor`.
 */

import { describe, expect, it, vi } from 'vitest'

import { createCapacitorPushProvider } from '../provider.js'
import type {
  CapacitorBadgePlugin,
  CapacitorLocalNotificationsPlugin,
  CapacitorPushActionPerformed,
  CapacitorPushNotificationSchema,
  CapacitorPushNotificationsPlugin,
} from '../types.js'

const createMockPushPlugin = () => {
  const listeners = new Map<string, Array<(payload: unknown) => void>>()
  const emit = (event: string, payload: unknown) => {
    for (const fn of [...(listeners.get(event) ?? [])]) {
      fn(payload)
    }
  }

  const delivered: CapacitorPushNotificationSchema[] = [
    { id: 'n1', title: 'Hello', body: 'World', data: { threadId: '42' } },
  ]

  const plugin: CapacitorPushNotificationsPlugin & {
    emit: typeof emit
    createChannel: ReturnType<typeof vi.fn>
    register: ReturnType<typeof vi.fn>
    unregister: ReturnType<typeof vi.fn>
  } = {
    emit,
    checkPermissions: vi.fn().mockResolvedValue({ receive: 'prompt' }),
    requestPermissions: vi.fn().mockResolvedValue({ receive: 'granted' }),
    createChannel: vi.fn().mockResolvedValue(undefined),
    register: vi.fn().mockImplementation(async () => {
      queueMicrotask(() => emit('registration', { value: 'fcm-device-token-abc' }))
    }),
    unregister: vi.fn().mockResolvedValue(undefined),
    getDeliveredNotifications: vi
      .fn()
      .mockImplementation(async () => ({ notifications: delivered })),
    removeDeliveredNotifications: vi.fn().mockResolvedValue(undefined),
    removeAllDeliveredNotifications: vi.fn().mockResolvedValue(undefined),
    addListener: vi
      .fn()
      .mockImplementation(async (event: string, fn: (payload: unknown) => void) => {
        const list = listeners.get(event) ?? []
        list.push(fn)
        listeners.set(event, list)
        return {
          remove: vi.fn().mockImplementation(async () => {
            const current = listeners.get(event) ?? []
            const idx = current.indexOf(fn)
            if (idx >= 0) current.splice(idx, 1)
          }),
        }
      }) as CapacitorPushNotificationsPlugin['addListener'],
  }

  return plugin
}

describe('@molecule/app-push-capacitor', () => {
  it('checks/requests permissions, creates Android channel, and resolves registration token', async () => {
    const pushPlugin = createMockPushPlugin()
    const provider = createCapacitorPushProvider({
      platform: 'android',
      androidChannelId: 'mail',
      androidChannelName: 'Mail',
      pushNotifications: pushPlugin,
    })

    expect(await provider.checkPermission()).toBe('prompt')
    expect(await provider.requestPermission()).toBe('granted')

    const token = await provider.register()
    expect(token.value).toBe('fcm-device-token-abc')
    expect(token.platform).toBe('android')
    expect(await provider.getToken()).toEqual(token)
    expect(pushPlugin.createChannel).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'mail', name: 'Mail' }),
    )

    await provider.unregister()
    expect(pushPlugin.unregister).toHaveBeenCalledTimes(1)
    expect(await provider.getToken()).toBeNull()
  })

  it('rejects register() when native registrationError fires', async () => {
    const pushPlugin = createMockPushPlugin()
    pushPlugin.register.mockImplementationOnce(async () => {
      queueMicrotask(() => pushPlugin.emit('registrationError', { error: 'APNs unavailable' }))
    })

    const provider = createCapacitorPushProvider({
      platform: 'ios',
      pushNotifications: pushPlugin,
    })

    await expect(provider.register()).rejects.toThrow(/APNs unavailable/)
  })

  it('delivers foreground notifications, tap actions, and token updates to listeners', async () => {
    const pushPlugin = createMockPushPlugin()
    const provider = createCapacitorPushProvider({
      platform: 'ios',
      pushNotifications: pushPlugin,
    })

    const received = vi.fn()
    const acted = vi.fn()
    const tokenChanged = vi.fn()

    const unsub1 = provider.onNotificationReceived(received)
    const unsub2 = provider.onNotificationAction(acted)
    const unsub3 = provider.onTokenChange(tokenChanged)
    await new Promise((resolve) => setTimeout(resolve, 0))

    pushPlugin.emit('pushNotificationReceived', { id: 'm1', title: 'Hi', body: 'Body' })
    expect(received).toHaveBeenCalledWith({
      notification: expect.objectContaining({ id: 'm1', title: 'Hi', body: 'Body' }),
      foreground: true,
    })

    const action: CapacitorPushActionPerformed = {
      actionId: 'tap',
      notification: { id: 'm1', title: 'Hi', data: { route: '/inbox' } },
    }
    pushPlugin.emit('pushNotificationActionPerformed', action)
    expect(acted).toHaveBeenCalledWith({
      notification: expect.objectContaining({ id: 'm1', data: { route: '/inbox' } }),
      actionId: 'tap',
    })

    pushPlugin.emit('registration', { value: 'apns-rotated-token' })
    expect(tokenChanged).toHaveBeenCalledWith(
      expect.objectContaining({ value: 'apns-rotated-token', platform: 'ios' }),
    )

    unsub1()
    unsub2()
    unsub3()
    provider.destroy()
  })

  it('delegates local notifications, delivered notifications, and badge counts', async () => {
    const pushPlugin = createMockPushPlugin()
    const localPlugin: CapacitorLocalNotificationsPlugin = {
      schedule: vi.fn().mockResolvedValue({ notifications: [{ id: 101 }] }),
      cancel: vi.fn().mockResolvedValue(undefined),
      getPending: vi.fn().mockResolvedValue({
        notifications: [{ id: 101, title: 'Reminder', body: 'Check inbox' }],
      }),
    }
    let badgeValue = 0
    const badgePlugin: CapacitorBadgePlugin = {
      get: vi.fn().mockImplementation(async () => ({ count: badgeValue })),
      set: vi.fn().mockImplementation(async ({ count }) => {
        badgeValue = count
      }),
      clear: vi.fn().mockImplementation(async () => {
        badgeValue = 0
      }),
    }

    const provider = createCapacitorPushProvider({
      platform: 'android',
      pushNotifications: pushPlugin,
      localNotifications: localPlugin,
      badge: badgePlugin,
    })

    const id = await provider.scheduleLocal({ id: '101', title: 'Reminder', body: 'Check inbox' })
    expect(id).toBe('101')
    expect(await provider.getPendingLocal()).toHaveLength(1)
    await provider.cancelLocal('101')
    expect(localPlugin.cancel).toHaveBeenCalledWith({ notifications: [{ id: 101 }] })

    const delivered = await provider.getDelivered()
    expect(delivered).toHaveLength(1)
    await provider.removeDelivered(['n1'])
    expect(pushPlugin.removeDeliveredNotifications).toHaveBeenCalledTimes(1)

    await provider.setBadge(4)
    expect(await provider.getBadge()).toBe(4)
    await provider.clearBadge()
    expect(await provider.getBadge()).toBe(0)
  })

  it('reports iOS platform token distinctly and clears only push token on unregister', async () => {
    const pushPlugin = createMockPushPlugin()
    pushPlugin.register.mockImplementationOnce(async () => {
      queueMicrotask(() => pushPlugin.emit('registration', { value: 'ios-fcm-bridged-token' }))
    })
    const provider = createCapacitorPushProvider({
      platform: 'ios',
      pushNotifications: pushPlugin,
    })

    const token = await provider.register()
    expect(token).toMatchObject({ value: 'ios-fcm-bridged-token', platform: 'ios' })
    expect(pushPlugin.createChannel).not.toHaveBeenCalled()

    await provider.unregister()
    expect(await provider.getToken()).toBeNull()
    expect(pushPlugin.unregister).toHaveBeenCalledTimes(1)
  })
})
