/**
 * Zero-dependency `@mention` parser and XSS-safe renderer for molecule.dev.
 *
 * @example
 * ```typescript
 * import { extractMentionHandles, renderMentions, setProvider } from '@molecule/api-mentions'
 * import { provider } from '@molecule/api-mentions-default'
 *
 * // Bond once at startup.
 * setProvider(provider)
 *
 * const body = 'Hey @Jane.Doe, see `@not_this` and ask @[Bob Smith](user_42).'
 *
 * // Who to notify (code is skipped, handles are lowercased and distinct):
 * extractMentionHandles(body, { maxMentions: 20 })
 * // → ['jane.doe', 'user_42']
 *
 * // Safe HTML for a page or an email:
 * renderMentions(body, {
 *   urlTemplate: (m) => `/users/${encodeURIComponent(m.id ?? m.handle)}`,
 * })
 * // → 'Hey <a class="mention" href="/users/Jane.Doe" data-mention-handle="Jane.Doe">@Jane.Doe</a>, '
 * //   + 'see `@not_this` and ask '
 * //   + '<a class="mention" href="/users/user_42" data-mention-id="user_42">@Bob Smith</a>.'
 *
 * // Markdown for a pipeline that renders Markdown later:
 * renderMentions(body, { format: 'markdown', urlTemplate: (m) => `/u/${m.handle}` })
 * // → 'Hey [@Jane.Doe](/u/Jane.Doe), see `@not_this` and ask [@Bob Smith](/u/user_42).'
 * ```
 * @remarks
 * - **Pure TypeScript, no I/O.** Parsing and rendering run in-process with no
 *   dependencies; nothing is looked up — resolving handles to users is yours.
 * - **Plain mentions:** `@` then a letter, digit or underscore, then letters,
 *   digits, combining marks or underscores, optionally joined by single `.`
 *   or `-` (Unicode letters count: `@José`). A handle never ends in `.` or
 *   `-` (`@jane.` is `jane`) and is at most {@link MAX_HANDLE_LENGTH} code
 *   points — a longer one is not a mention, never a cut-short one.
 * - **What is NOT a plain mention:**
 *   - an `@` right after a letter, digit, underscore or one of
 *     `@ . / \ + - = % &` — so `jane@example.com`, `site.com/@jane`,
 *     `\@jane` and `x+tag@host` are skipped (`*@jane*` and `~~@jane~~`
 *     are mentions);
 *   - a handle followed by `@` or `/` — `@jane@example.social` (a remote
 *     address) and `@scope/package` (a package or path).
 * - **Structured mentions:** `@[Display Name](id)` — the display name is 1 to
 *   {@link MAX_DISPLAY_NAME_LENGTH} code points with no `[`, `]` or line
 *   break (trimmed, and not blank); the id is 1 to {@link MAX_ID_LENGTH}
 *   characters of `A-Z a-z 0-9 _ . : -`. Its `handle` is the id. Mentions
 *   inside the display name are part of it, not separate mentions.
 * - **Code is skipped by default:** a fenced block opens at a line whose first
 *   non-blank characters are three or more backticks or tildes and runs to a
 *   closing line of at least as many of the same character (or the end of
 *   the text); inline code spans follow CommonMark (backslash-escaped
 *   openers, equal-length closers, no crossing a blank line). Indented code
 *   blocks, links and HTML are not parsed: only code is skipped.
 * - **`extractHandles()` normalizes** each handle with
 *   {@link normalizeHandle} (Unicode NFC, then lowercase) — store usernames
 *   the same way so lookups match — and `maxMentions` caps the DISTINCT
 *   handles. In `parse()` and `render()` it caps the mentions.
 * - **`render()` output, per format:**
 *   - `html` (default) escapes the whole text and every attribute (`&`, `<`,
 *     `>`, `"`, `'`). A mention becomes
 *     `<a class="mention" href="…" data-mention-handle="…">@label</a>`
 *     (`data-mention-id` for a structured mention), or the same as a `<span>`
 *     without a safe URL.
 *   - `markdown` writes `[@label](url)` with the label Markdown-escaped and
 *     the destination encoded; without a safe URL a plain mention is left as
 *     written and a structured one becomes `@label`. Surrounding text is not
 *     escaped — never insert it as HTML.
 *   - `plain` turns structured mentions into `@Display Name`.
 * - **Links are checked by {@link isSafeMentionUrl}:** only `http:`/`https:`
 *   and relative URLs, with no whitespace, control characters or character
 *   references (browsers drop tabs and newlines before reading a scheme, and
 *   Markdown decodes `&colon;`). Any other `urlTemplate` result — including
 *   `javascript:`, `data:` and `vbscript:` URLs in any letter case — renders
 *   that mention unlinked, so a crafted id can never inject a script URL.
 * - **Safe on hostile input.** Each `@` is examined once with bounded
 *   patterns, and code detection is a single pass, so time grows linearly
 *   with the text — a megabyte of near-miss mentions or backticks cannot
 *   trigger catastrophic backtracking.
 * - **Options are validated on every call.** A non-string text, an unknown
 *   `format`, a non-function `urlTemplate` or a negative or fractional
 *   `maxMentions` throws instead of silently parsing or escaping less.
 *
 * @module
 */

export * from './browser-guard.js'
export {
  MAX_DISPLAY_NAME_LENGTH,
  MAX_HANDLE_LENGTH,
  MAX_ID_LENGTH,
  normalizeHandle,
} from './parse.js'
export * from './provider.js'
export { escapeHtml, escapeMarkdown, isSafeMentionUrl } from './render.js'
