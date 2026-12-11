/**
 * Type definitions for the Capacitor push notifications provider.
 *
 * @module
 */

/** Minimal listener handle returned by Capacitor plugins. */
export interface CapacitorListenerHandle {
  /** Removes this native event listener. */
  remove(): Promise<void>
}

/** Notification schema emitted by `@capacitor/push-notifications`. */
export interface CapacitorPushNotificationSchema {
  id: string
  title?: string
  subtitle?: string
  body?: string
  data?: Record<string, unknown>
  badge?: number
  group?: string
  tag?: string
}

/** Action performed event emitted by `@capacitor/push-notifications`. */
export interface CapacitorPushActionPerformed {
  actionId: string
  inputValue?: string
  notification: CapacitorPushNotificationSchema
}

/** Minimal structural contract for `@capacitor/push-notifications`. */
export interface CapacitorPushNotificationsPlugin {
  checkPermissions(): Promise<{ receive: string }>
  requestPermissions(): Promise<{ receive: string }>
  register(): Promise<void>
  unregister?(): Promise<void>
  getDeliveredNotifications(): Promise<{ notifications: CapacitorPushNotificationSchema[] }>
  removeDeliveredNotifications(options: {
    notifications: CapacitorPushNotificationSchema[]
  }): Promise<void>
  removeAllDeliveredNotifications(): Promise<void>
  createChannel?(channel: {
    id: string
    name: string
    description?: string
    importance?: number
    sound?: string
  }): Promise<void>
  addListener(
    eventName: 'registration',
    listenerFunc: (token: { value: string }) => void,
  ): Promise<CapacitorListenerHandle>
  addListener(
    eventName: 'registrationError',
    listenerFunc: (error: { error?: string } | unknown) => void,
  ): Promise<CapacitorListenerHandle>
  addListener(
    eventName: 'pushNotificationReceived',
    listenerFunc: (notification: CapacitorPushNotificationSchema) => void,
  ): Promise<CapacitorListenerHandle>
  addListener(
    eventName: 'pushNotificationActionPerformed',
    listenerFunc: (action: CapacitorPushActionPerformed) => void,
  ): Promise<CapacitorListenerHandle>
}

/** Minimal structural contract for `@capacitor/local-notifications`. */
export interface CapacitorLocalNotificationsPlugin {
  schedule(options: {
    notifications: Array<{
      id: number
      title: string
      body: string
      extra?: Record<string, unknown>
      sound?: string
      channelId?: string
      schedule?: { at?: Date; every?: string }
    }>
  }): Promise<{ notifications: Array<{ id: number }> }>
  cancel(options: { notifications: Array<{ id: number }> }): Promise<void>
  getPending(): Promise<{
    notifications: Array<{
      id: number
      title?: string
      body?: string
      extra?: Record<string, unknown>
    }>
  }>
}

/** Minimal structural contract for `@capawesome/capacitor-badge`. */
export interface CapacitorBadgePlugin {
  get(): Promise<{ count: number }>
  set(options: { count: number }): Promise<void>
  clear(): Promise<void>
}

/**
 * Configuration options for `createCapacitorPushProvider()`.
 */
export interface CapacitorPushConfig {
  /** Android notification channel ID created on registration (required on Android 8+). */
  androidChannelId?: string
  /** Display name for the Android notification channel. */
  androidChannelName?: string
  /** Description for the Android notification channel. */
  androidChannelDescription?: string
  /** Milliseconds to wait for OS token registration before rejecting (default `15000`). */
  registrationTimeoutMs?: number
  /** Explicit platform override (`'ios' | 'android' | 'web'`); auto-detected via Capacitor otherwise. */
  platform?: 'ios' | 'android' | 'web'
  /** Optional injected `@capacitor/push-notifications` plugin (for tests or custom wrappers). */
  pushNotifications?: CapacitorPushNotificationsPlugin
  /** Optional injected `@capacitor/local-notifications` plugin. */
  localNotifications?: CapacitorLocalNotificationsPlugin
  /** Optional injected `@capawesome/capacitor-badge` plugin. */
  badge?: CapacitorBadgePlugin
}
