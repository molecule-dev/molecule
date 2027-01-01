/**
 * Capacitor native push notifications provider for `@molecule/app-push`.
 *
 * Bridges `@capacitor/push-notifications` (FCM on Android, APNs on iOS) into
 * Molecule's `PushProvider` interface so `enablePushOnCurrentDevice()` and
 * `@molecule/app-platform`'s `createCapacitorApp()` work out of the box.
 *
 * @example
 * ```typescript
 * import { setProvider } from '@molecule/app-push'
 * import { createCapacitorPushProvider } from '@molecule/app-push-capacitor'
 *
 * setProvider(
 *   createCapacitorPushProvider({
 *     androidChannelId: 'default',
 *     androidChannelName: 'Notifications',
 *   }),
 * )
 * ```
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Bond inside the native shell only, before first render:** guard
 *   `setProvider(createCapacitorPushProvider(...))` behind `Capacitor.isNativePlatform()`
 *   before any `@molecule/app-push` call (browser builds must keep Web Push; late bonding
 *   lets `@molecule/app-push` auto-bond Web Push first). Set `androidChannelId` and
 *   `androidChannelName` for Android 8+.
 * - **Distinguish raw APNs device tokens vs FCM registration tokens:** on iOS,
 *   `@capacitor/push-notifications` emits raw APNs hex device tokens by default, which
 *   `@molecule/api-push-notifications-fcm` rejects with `INVALID_ARGUMENT`. When routing
 *   iOS (`pushPlatform: 'apn'`) through FCM, bridge `Messaging.messaging().apnsToken` in
 *   `AppDelegate.swift` so Capacitor emits the FCM registration token instead.
 * - **Permission and unregister lifecycle:** request permission from an explicit user
 *   control (iOS denial is permanent until Settings); `unregister()` clears only push
 *   registration/token state on the device without invalidating the authenticated session.
 *
 * @module
 */

export * from './provider.js'
export * from './types.js'
