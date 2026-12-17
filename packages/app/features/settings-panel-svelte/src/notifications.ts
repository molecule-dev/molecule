/**
 * Opt-in push notification controls for `@molecule/app-settings-panel-svelte`.
 *
 * Kept on its own `./notifications` entry so apps using the settings panel
 * without web push do not need to install or bundle `@molecule/app-push`.
 *
 * @module
 */

export type { NotificationsSectionProps, PushToggleOutcome } from './notifications-types.js'
export { default as NotificationsSection } from './NotificationsSection.svelte'
export * from './pushToggle.js'
