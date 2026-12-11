/**
 * Capacitor push notifications provider implementation for `@molecule/app-push`.
 *
 * Bridges `@capacitor/push-notifications` (FCM on Android, APNs on iOS), optional
 * `@capacitor/local-notifications`, and optional `@capawesome/capacitor-badge`
 * into Molecule's `PushProvider` contract.
 *
 * @module
 */

import { getLogger } from '@molecule/app-logger'
import type {
  LocalNotificationOptions,
  NotificationActionEvent,
  NotificationActionListener,
  NotificationReceivedEvent,
  NotificationReceivedListener,
  PermissionStatus,
  PushNotification,
  PushProvider,
  PushRegisterOptions,
  PushToken,
  TokenChangeListener,
} from '@molecule/app-push'

import type {
  CapacitorBadgePlugin,
  CapacitorListenerHandle,
  CapacitorLocalNotificationsPlugin,
  CapacitorPushActionPerformed,
  CapacitorPushConfig,
  CapacitorPushNotificationSchema,
  CapacitorPushNotificationsPlugin,
} from './types.js'

const PUSH_PACKAGE = '@capacitor/push-notifications'
const LOCAL_PACKAGE = '@capacitor/local-notifications'
const BADGE_PACKAGE = '@capawesome/capacitor-badge'
const CORE_PACKAGE = '@capacitor/core'
const DEFAULT_REGISTRATION_TIMEOUT_MS = 15_000

/**
 * Maps Capacitor's permission state string to Molecule's `PermissionStatus`.
 *
 * @param status - Raw Capacitor permission string (`granted`, `denied`, `prompt`, `prompt-with-rationale`).
 * @returns Normalized `PermissionStatus`.
 */
function mapPermissionStatus(status: string): PermissionStatus {
  switch (status) {
    case 'granted':
      return 'granted'
    case 'denied':
      return 'denied'
    case 'prompt':
    case 'prompt-with-rationale':
      return 'prompt'
    default:
      return 'default'
  }
}

/**
 * Maps a Capacitor push notification schema to Molecule's `PushNotification`.
 *
 * @param raw - Native Capacitor notification payload.
 * @returns Normalized `PushNotification`.
 */
function mapNotification(raw: CapacitorPushNotificationSchema): PushNotification {
  return {
    id: raw.id,
    title: raw.title ?? '',
    body: raw.body,
    data: raw.data,
    badge: raw.badge,
    tag: raw.tag ?? raw.group,
  }
}

/**
 * Converts a string notification ID into a stable positive 32-bit integer required by
 * `@capacitor/local-notifications`.
 *
 * @param id - String identifier (numeric or arbitrary string).
 * @returns Positive 32-bit integer ID.
 */
function toNumericNotificationId(id: string): number {
  if (/^\d+$/.test(id)) {
    const parsed = Number.parseInt(id, 10)
    if (Number.isSafeInteger(parsed) && parsed > 0 && parsed <= 2_147_483_647) {
      return parsed
    }
  }
  let hash = 2166136261
  for (let i = 0; i < id.length; i += 1) {
    hash ^= id.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 1 || 1
}

/**
 * Resolves the current runtime platform (`'ios'`, `'android'`, or `'web'`).
 *
 * @param override - Explicit platform override from config.
 * @returns Detected platform identifier.
 */
async function detectPlatform(
  override?: 'ios' | 'android' | 'web',
): Promise<'ios' | 'android' | 'web'> {
  if (override) return override
  const winCap = (globalThis as { Capacitor?: { getPlatform?: () => string } }).Capacitor
  if (typeof winCap?.getPlatform === 'function') {
    const p = winCap.getPlatform()
    if (p === 'ios' || p === 'android' || p === 'web') return p
  }
  try {
    const mod = (await import(CORE_PACKAGE)) as {
      Capacitor?: { getPlatform?: () => string }
    }
    const p = mod.Capacitor?.getPlatform?.()
    if (p === 'ios' || p === 'android' || p === 'web') return p
  } catch (_error) {
    // @capacitor/core is optional; fall through to web default when unavailable.
  }
  return 'web'
}

/**
 * Creates a Capacitor push notifications provider implementing `@molecule/app-push`.
 *
 * @param config - Optional channel, timeout, platform, or plugin overrides.
 * @returns A `PushProvider` backed by `@capacitor/push-notifications`.
 */
export function createCapacitorPushProvider(config: CapacitorPushConfig = {}): PushProvider {
  const logger = getLogger('push')
  const timeoutMs = config.registrationTimeoutMs ?? DEFAULT_REGISTRATION_TIMEOUT_MS
  const handles: CapacitorListenerHandle[] = []
  let currentToken: PushToken | null = null
  let cachedBadgeCount = 0
  let androidChannelEnsured = false
  let nextLocalId = 1

  const loadPushPlugin = async (): Promise<CapacitorPushNotificationsPlugin> => {
    if (config.pushNotifications) return config.pushNotifications
    try {
      const mod = (await import(PUSH_PACKAGE)) as {
        PushNotifications?: CapacitorPushNotificationsPlugin
      }
      if (mod.PushNotifications) return mod.PushNotifications
      throw new TypeError('Module does not export PushNotifications')
    } catch (error) {
      throw new Error(
        `\`${PUSH_PACKAGE}\` is required but not installed. Install it with: \`npm install ${PUSH_PACKAGE}\``,
        { cause: error },
      )
    }
  }

  const loadLocalPlugin = async (): Promise<CapacitorLocalNotificationsPlugin> => {
    if (config.localNotifications) return config.localNotifications
    try {
      const mod = (await import(LOCAL_PACKAGE)) as {
        LocalNotifications?: CapacitorLocalNotificationsPlugin
      }
      if (mod.LocalNotifications) return mod.LocalNotifications
      throw new TypeError('Module does not export LocalNotifications')
    } catch (error) {
      throw new Error(
        `\`${LOCAL_PACKAGE}\` is required but not installed. Install it with: \`npm install ${LOCAL_PACKAGE}\``,
        { cause: error },
      )
    }
  }

  const loadOptionalBadgePlugin = async (): Promise<CapacitorBadgePlugin | undefined> => {
    if (config.badge) return config.badge
    try {
      const mod = (await import(BADGE_PACKAGE)) as { Badge?: CapacitorBadgePlugin }
      return mod.Badge
    } catch (_error) {
      // @capawesome/capacitor-badge is optional; fall back to navigator.setAppBadge / local count.
      return undefined
    }
  }

  const ensureAndroidChannel = async (
    plugin: CapacitorPushNotificationsPlugin,
    platform: 'ios' | 'android' | 'web',
  ): Promise<void> => {
    if (platform !== 'android' || androidChannelEnsured || !config.androidChannelId) return
    if (typeof plugin.createChannel !== 'function') return
    try {
      await plugin.createChannel({
        id: config.androidChannelId,
        name: config.androidChannelName ?? config.androidChannelId,
        description: config.androidChannelDescription,
        importance: 4,
      })
      androidChannelEnsured = true
    } catch (error) {
      logger.warn('Failed to create Android push notification channel', error)
    }
  }

  /**
   * Attaches a Capacitor plugin listener safely even when the returned unsubscribe
   * function is invoked before the async `addListener()` promise resolves.
   *
   * @param attach - Async function returning a Capacitor listener handle.
   * @returns Synchronous unsubscribe function.
   */
  const attachManagedListener = (attach: () => Promise<CapacitorListenerHandle>): (() => void) => {
    let disposed = false
    let activeHandle: CapacitorListenerHandle | undefined

    void attach()
      .then((handle) => {
        if (disposed) {
          void handle.remove().catch((_err) => {
            // Best-effort cleanup when unsubscribed before listener registration completed.
          })
          return
        }
        activeHandle = handle
        handles.push(handle)
      })
      .catch((error) => {
        logger.warn('Failed to attach Capacitor push listener', error)
      })

    return () => {
      disposed = true
      if (activeHandle) {
        const idx = handles.indexOf(activeHandle)
        if (idx >= 0) handles.splice(idx, 1)
        void activeHandle.remove().catch((_err) => {
          // Best-effort cleanup on unsubscribe.
        })
        activeHandle = undefined
      }
    }
  }

  const provider: PushProvider = {
    async checkPermission(): Promise<PermissionStatus> {
      const plugin = await loadPushPlugin()
      const result = await plugin.checkPermissions()
      return mapPermissionStatus(result.receive)
    },

    async requestPermission(): Promise<PermissionStatus> {
      const plugin = await loadPushPlugin()
      const result = await plugin.requestPermissions()
      return mapPermissionStatus(result.receive)
    },

    async register(_options?: PushRegisterOptions): Promise<PushToken> {
      const [plugin, platform] = await Promise.all([
        loadPushPlugin(),
        detectPlatform(config.platform),
      ])
      await ensureAndroidChannel(plugin, platform)

      return await new Promise<PushToken>((resolve, reject) => {
        let settled = false
        let regHandle: CapacitorListenerHandle | undefined
        let errHandle: CapacitorListenerHandle | undefined

        const cleanup = (): void => {
          clearTimeout(timer)
          void regHandle?.remove().catch((_err) => {
            // Best-effort cleanup of one-shot registration listener.
          })
          void errHandle?.remove().catch((_err) => {
            // Best-effort cleanup of one-shot registrationError listener.
          })
        }

        const timer = setTimeout(() => {
          if (settled) return
          settled = true
          cleanup()
          reject(new Error(`Push notification registration timed out after ${timeoutMs}ms.`))
        }, timeoutMs)

        void Promise.all([
          plugin.addListener('registration', (token) => {
            if (settled) return
            settled = true
            cleanup()
            const pushToken: PushToken = {
              value: token.value,
              platform,
              timestamp: Date.now(),
            }
            currentToken = pushToken
            logger.debug('Capacitor push token registered', pushToken.platform)
            resolve(pushToken)
          }),
          plugin.addListener('registrationError', (err) => {
            if (settled) return
            settled = true
            cleanup()
            const message =
              err && typeof err === 'object' && 'error' in err && typeof err.error === 'string'
                ? err.error
                : String(err)
            reject(new Error(`Push notification registration failed: ${message}`))
          }),
        ])
          .then(([h1, h2]) => {
            regHandle = h1
            errHandle = h2
            if (settled) {
              cleanup()
              return
            }
            return plugin.register()
          })
          .catch((error) => {
            if (settled) return
            settled = true
            cleanup()
            reject(error instanceof Error ? error : new Error(String(error)))
          })
      })
    },

    async unregister(): Promise<void> {
      const plugin = await loadPushPlugin()
      if (typeof plugin.unregister === 'function') {
        await plugin.unregister()
      }
      currentToken = null
    },

    async getToken(): Promise<PushToken | null> {
      return currentToken
    },

    onNotificationReceived(listener: NotificationReceivedListener): () => void {
      return attachManagedListener(async () => {
        const plugin = await loadPushPlugin()
        return plugin.addListener('pushNotificationReceived', (raw) => {
          const event: NotificationReceivedEvent = {
            notification: mapNotification(raw),
            foreground: true,
          }
          listener(event)
        })
      })
    },

    onNotificationAction(listener: NotificationActionListener): () => void {
      return attachManagedListener(async () => {
        const plugin = await loadPushPlugin()
        return plugin.addListener(
          'pushNotificationActionPerformed',
          (action: CapacitorPushActionPerformed) => {
            const event: NotificationActionEvent = {
              notification: mapNotification(action.notification),
              actionId: action.actionId,
            }
            listener(event)
          },
        )
      })
    },

    onTokenChange(listener: TokenChangeListener): () => void {
      return attachManagedListener(async () => {
        const [plugin, platform] = await Promise.all([
          loadPushPlugin(),
          detectPlatform(config.platform),
        ])
        return plugin.addListener('registration', (raw) => {
          const token: PushToken = {
            value: raw.value,
            platform,
            timestamp: Date.now(),
          }
          currentToken = token
          listener(token)
        })
      })
    },

    async scheduleLocal(options: LocalNotificationOptions): Promise<string> {
      const local = await loadLocalPlugin()
      const stringId = options.id ?? String(nextLocalId++)
      const numericId = toNumericNotificationId(stringId)
      const schedule =
        options.at || options.repeat
          ? {
              ...(options.at ? { at: options.at } : {}),
              ...(options.repeat ? { every: options.repeat } : {}),
            }
          : undefined

      await local.schedule({
        notifications: [
          {
            id: numericId,
            title: options.title,
            body: options.body ?? '',
            extra: options.extra,
            sound: options.sound,
            channelId: options.channelId ?? config.androidChannelId,
            ...(schedule ? { schedule } : {}),
          },
        ],
      })
      return String(numericId)
    },

    async cancelLocal(id: string): Promise<void> {
      const local = await loadLocalPlugin()
      await local.cancel({ notifications: [{ id: toNumericNotificationId(id) }] })
    },

    async cancelAllLocal(): Promise<void> {
      const local = await loadLocalPlugin()
      const pending = await local.getPending()
      if (pending.notifications.length > 0) {
        await local.cancel({
          notifications: pending.notifications.map((n) => ({ id: n.id })),
        })
      }
    },

    async getPendingLocal(): Promise<LocalNotificationOptions[]> {
      const local = await loadLocalPlugin()
      const pending = await local.getPending()
      return pending.notifications.map((n) => ({
        id: String(n.id),
        title: n.title ?? '',
        body: n.body,
        extra: n.extra,
      }))
    },

    async getDelivered(): Promise<PushNotification[]> {
      const plugin = await loadPushPlugin()
      const { notifications } = await plugin.getDeliveredNotifications()
      return notifications.map(mapNotification)
    },

    async removeDelivered(ids: string[]): Promise<void> {
      const plugin = await loadPushPlugin()
      const idSet = new Set(ids)
      const { notifications } = await plugin.getDeliveredNotifications()
      const matching = notifications.filter((n) => idSet.has(n.id))
      if (matching.length > 0) {
        await plugin.removeDeliveredNotifications({ notifications: matching })
      }
    },

    async removeAllDelivered(): Promise<void> {
      const plugin = await loadPushPlugin()
      await plugin.removeAllDeliveredNotifications()
    },

    async setBadge(count: number): Promise<void> {
      const normalized = Math.max(0, Math.floor(count))
      cachedBadgeCount = normalized
      const badgePlugin = await loadOptionalBadgePlugin()
      if (badgePlugin) {
        await badgePlugin.set({ count: normalized })
        return
      }
      const nav = globalThis.navigator as
        | { setAppBadge?: (count?: number) => Promise<void>; clearAppBadge?: () => Promise<void> }
        | undefined
      if (normalized === 0 && typeof nav?.clearAppBadge === 'function') {
        await nav.clearAppBadge()
      } else if (typeof nav?.setAppBadge === 'function') {
        await nav.setAppBadge(normalized)
      }
    },

    async getBadge(): Promise<number> {
      const badgePlugin = await loadOptionalBadgePlugin()
      if (badgePlugin) {
        const { count } = await badgePlugin.get()
        cachedBadgeCount = count
        return count
      }
      return cachedBadgeCount
    },

    async clearBadge(): Promise<void> {
      cachedBadgeCount = 0
      const badgePlugin = await loadOptionalBadgePlugin()
      if (badgePlugin) {
        await badgePlugin.clear()
        return
      }
      const nav = globalThis.navigator as { clearAppBadge?: () => Promise<void> } | undefined
      if (typeof nav?.clearAppBadge === 'function') {
        await nav.clearAppBadge()
      }
    },

    destroy(): void {
      for (const handle of handles) {
        void handle.remove().catch((_err) => {
          // Best-effort cleanup on provider destroy.
        })
      }
      handles.length = 0
    },
  }

  return provider
}

/** Default Capacitor push notifications provider. */
export const provider: PushProvider = createCapacitorPushProvider()
