/**
 * Provider-agnostic outbound messaging channel interface for molecule.dev.
 *
 * Defines the {@link ChannelProvider} interface shared by every channel
 * bond (Slack, Discord, WhatsApp, Telegram, Facebook Messenger, etc.) and
 * normalized message types (`OutboundMessage`, `SendResult`,
 * `InboundMessage`, `ChannelFeatures`).
 *
 * Channels are a **named-multi-provider** bond category: an app typically
 * has more than one outbound channel wired up at once, so providers are
 * registered under distinct names (`'slack'`, `'discord'`, etc.) using the
 * named overload of `bond()`. A singleton fallback is supported for apps
 * that only use one channel.
 *
 * @example
 * ```typescript
 * import { setProvider, requireProviderByName } from '@molecule/api-channel'
 * import { provider as slack } from '@molecule/api-channel-slack'
 * import { provider as discord } from '@molecule/api-channel-discord'
 *
 * // App startup: bond every channel the app uses.
 * setProvider('slack', slack)
 * setProvider('discord', discord)
 *
 * // Anywhere: pick the channel by name.
 * const ch = requireProviderByName('slack')
 * await ch.sendMessage('C123', { kind: 'text', text: 'hello' })
 * ```
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Resolve destinations server-side and address by name:** recipient IDs are
 *   channel-native (Slack channel ID `C...`, Discord snowflake, Telegram chat ID,
 *   WhatsApp E.164) and must be resolved from server config/data, never client request
 *   input. In multi-channel apps always use `requireProviderByName(name)` or
 *   `getAllProviders()` (the first `setProvider(name, p)` remains singleton fallback).
 * - **Channel-specific escaping and mention handling:** format per bonded channel name
 *   before calling `sendMessage()`: escape `&`, `<`, `>` for Slack mrkdwn (prevents
 *   `<!channel>` pings and forged `<url|label>` links), escape Markdown controls and
 *   insert a zero-width space after `@` on Discord (defuses `@everyone`/`@here`/role
 *   mentions), escape `&`, `<`, `>`, `"` for Telegram HTML mode, and allow only
 *   `http:`/`https:` links.
 * - **Feature gating and token isolation:** inspect `listSupportedFeatures()` before
 *   sending rich/media payloads (fall back to `{ kind: 'text' }`), keep provider tokens
 *   server-side, and catch/log send failures so alert outages do not fail caller requests.
 *
 * @e2e
 * Integration checklist (drive the real UI against the live preview with no mocks, adapt
 * each item to this app's actual screens/flows, and check every box off one by one;
 * a box you cannot check is an integration bug to fix, not a skip):
 * - [ ] Each channel-notifying flow produces a message (captured via `read_activity` filter
 *   type `'channel'` in sandboxes) targeting the server-configured destination.
 * - [ ] The captured message carries readable, channel-escaped text with no raw mention
 *   injection, `undefined` placeholders, or leaked secrets.
 * - [ ] Failed sends (unbonded or misconfigured channel) are logged/reported visibly.
 *
 * @module
 */

// Type exports
export * from './browser-guard.js'
export * from './types.js'

// Provider exports
export * from './provider.js'
