/**
 * Opt-in push notification controls for `@molecule/app-settings-panel-vue`.
 *
 * Kept on its own `./notifications` entry so apps using the settings panel
 * without web push do not need to install or bundle `@molecule/app-push`.
 *
 * @module
 */

export * from './NotificationsSection.js'
export * from './pushToggle.js'
export type { NotificationsSectionProps } from './types.js'
