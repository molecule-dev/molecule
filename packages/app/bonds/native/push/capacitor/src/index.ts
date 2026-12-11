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
 * @module
 */

export * from './provider.js'
export * from './types.js'
