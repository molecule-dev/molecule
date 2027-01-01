/**
 * Emoji reaction bar.
 *
 * Exports `<EmojiReactions>` and the `EmojiReaction` type: one toggle
 * chip per existing reaction plus an optional "+" quick-pick popover.
 * Standalone (not coupled to a message-bubble layout, unlike
 * `MessageReactions` in `@molecule/app-message-bubble-react`).
 *
 * @example
 * ```tsx
 * import { EmojiReactions } from '@molecule/app-emoji-reactions-react'
 *
 * <EmojiReactions
 *   reactions={[
 *     { emoji: '👍', count: 12, reactedByMe: true },
 *     { emoji: '❤️', count: 5 },
 *   ]}
 *   onToggle={(emoji) => toggleReaction(postId, emoji)}
 *   onAdd={(emoji) => addReaction(postId, emoji)}
 * />
 * ```
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Map summary counts and viewer reactions into `EmojiReaction[]`:** convert backend
 *   `{ counts: Record<string, number>, userReactions: string[] }` into typed
 *   `EmojiReaction[]` (`{ emoji, count, reactedByMe: userReactions.includes(emoji) }`),
 *   omitting zero-count entries and validating response shape so failed loads never look
 *   like an empty reaction bar.
 * - **Removal and per-reaction pending state:** `<EmojiReactions>` is fully controlled
 *   (`onToggle` / `onAdd` return `void` and never mutate counts). Guard in-flight toggles
 *   with a per-`(resource, emoji)` `Set` so sibling emojis stay interactive while
 *   preventing duplicate writes; remove via DELETE when `reactedByMe` is `true` and resync
 *   only if still mounted on the same resource.
 * - **Quick-picks, tooltips, and selectors:** the "+" quick-pick popover renders only when
 *   `onAdd` is passed (default picks overrideable via `quickPicks`). `renderTooltip(r)`
 *   replaces the default `t('reactions.count')` title unless nullish. Interactive
 *   `data-mol-id`s: `emoji-reaction`, `emoji-reaction-add`, `emoji-reaction-pick`.
 * - **Styling and i18n:** requires a wired ClassMap bond and `I18nProvider`
 *   (companion locale bond: `@molecule/app-locales-emoji-reactions`).
 *
 * @module
 */

export * from './EmojiReactions.js'
