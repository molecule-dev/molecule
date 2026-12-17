/**
 * `@mention` parsing, handle extraction and safe rendering core interface for
 * molecule.dev.
 *
 * Defines the standard interface for finding mentions in user-written text —
 * plain handles (`@jane.doe`) and structured mentions from a mention picker
 * (`@[Jane Doe](user_123)`) — listing who was mentioned, and rendering the
 * mentions as links. Bond a concrete provider such as
 * `@molecule/api-mentions-default` with `setProvider()`.
 *
 * @example
 * ```typescript
 * import {
 *   extractMentionHandles,
 *   parseMentions,
 *   renderMentions,
 *   setProvider,
 * } from '@molecule/api-mentions'
 * import { provider } from '@molecule/api-mentions-default'
 *
 * // Bond a provider once at startup.
 * setProvider(provider)
 *
 * const body = 'Thanks @Alice and @[Bob Smith](user_42)! Ping alice@example.com later.'
 *
 * // Who to notify: distinct, lowercased; the email address is not a mention.
 * extractMentionHandles(body, { maxMentions: 20 })
 * // → ['alice', 'user_42']
 *
 * // Where each mention is.
 * parseMentions(body)
 * // → [
 * //   { raw: '@Alice', handle: 'Alice', start: 7, end: 13 },
 * //   { raw: '@[Bob Smith](user_42)', handle: 'user_42', id: 'user_42',
 * //     displayName: 'Bob Smith', start: 18, end: 39 },
 * // ]
 *
 * // Safe HTML (the default format): the whole text is escaped.
 * renderMentions(body, {
 *   urlTemplate: (m) => `/users/${encodeURIComponent(m.id ?? m.handle)}`,
 * })
 * // → 'Thanks <a class="mention" href="/users/Alice" data-mention-handle="Alice">@Alice</a> and …'
 *
 * // Plain text for push notifications and email subjects.
 * renderMentions(body, { format: 'plain' })
 * // → 'Thanks @Alice and @Bob Smith! Ping alice@example.com later.'
 * ```
 * @remarks
 * - **Notify from `extractMentionHandles()`, with `maxMentions`.** It returns
 *   each handle once, lowercased, so `@Alice @alice` notifies one user, and
 *   `maxMentions` caps the distinct handles so one message cannot notify
 *   thousands. Resolve handles to users case-insensitively and notify only
 *   users who may see the text.
 * - **A structured mention's `handle` is its `id`.** `extractMentionHandles()`
 *   lowercases it with everything else; when your ids are case-sensitive,
 *   read `id` from `parseMentions()` instead.
 * - **`renderMentions()` defaults to `'html'`, which escapes the WHOLE text**
 *   (`&`, `<`, `>`, `"`, `'`), so its result is safe to insert into a page.
 *   Pass plain user text, not HTML you built — that would be escaped too. The
 *   `markdown` and `plain` formats do NOT escape the surrounding text: never
 *   insert them as HTML.
 * - **Links only point to `http(s):` or relative URLs.** A `urlTemplate`
 *   result that is anything else (`javascript:`, `data:`, an empty string,
 *   whitespace or control characters) renders that mention without a link
 *   instead of throwing. Encode what you interpolate with
 *   `encodeURIComponent()`.
 * - **Mentions in code are skipped by default** (fenced blocks and inline
 *   code spans), in `parseMentions()`, `extractMentionHandles()` and
 *   `renderMentions()` alike; pass `ignoreCodeBlocks: false` to include them.
 * - **`start`/`end` index the input**, so `text.slice(start, end) === raw`.
 *   Matches are in text order and never overlap.
 * - The helpers THROW when no provider is bonded. All methods are
 *   synchronous and never mutate their input.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './types.js'
