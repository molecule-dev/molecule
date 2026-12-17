/**
 * Type definitions for the mentions core interface.
 *
 * @module
 */

/**
 * One `@mention` found in a text.
 *
 * Two syntaxes are mentions: a plain handle (`@jane.doe`) and a structured
 * mention inserted by a mention picker (`@[Jane Doe](user_123)`).
 */
export interface MentionMatch {
  /**
   * The exact source text of the mention, `@` included:
   * `text.slice(start, end) === raw`.
   */
  raw: string

  /**
   * The handle without the `@`, as written (not lowercased). For a structured
   * mention this is its `id`. Compare handles case-insensitively, or use
   * `extractHandles()`, which lowercases them.
   */
  handle: string

  /**
   * The id of a structured mention (`user_123` in `@[Jane Doe](user_123)`),
   * kept exactly as written. Absent on plain `@handle` mentions.
   */
  id?: string

  /**
   * The display name of a structured mention (`Jane Doe`), trimmed. Absent on
   * plain `@handle` mentions. It is user-written text: escape it wherever you
   * output it (`render()` does).
   */
  displayName?: string

  /** Index of the `@` in the input (inclusive). */
  start: number

  /** Index just past the mention in the input (exclusive). */
  end: number
}

/**
 * Options for `parse()` and `extractHandles()`.
 */
export interface MentionParseOptions {
  /**
   * The most results to return: `parse()` returns at most this many matches
   * (the first ones in the text), `extractHandles()` at most this many
   * distinct handles. A whole number ≥ 0; anything else throws a
   * `RangeError`. Default: no limit.
   *
   * Set it whenever the result drives notifications, so one message cannot
   * notify thousands of users.
   */
  maxMentions?: number

  /**
   * Skip mentions inside Markdown code: fenced blocks (```` ``` ```` or
   * `~~~`) and inline code spans (`` `@not_a_mention` ``). Default `true`;
   * only `false` turns it off.
   */
  ignoreCodeBlocks?: boolean
}

/**
 * The output formats `render()` supports.
 */
export const MENTION_FORMATS = ['markdown', 'html', 'plain'] as const

/**
 * An output format for `render()`:
 * - `html` (default) — the WHOLE text is HTML-escaped, and each mention becomes
 *   `<a class="mention" href="…">` (or a `<span class="mention">` without a
 *   safe URL). The result is safe to insert as HTML.
 * - `markdown` — each mention becomes a Markdown link `[@Jane Doe](url)`; the
 *   rest of the text is unchanged Markdown.
 * - `plain` — structured mentions become `@Jane Doe`; the rest is unchanged.
 */
export type MentionFormat = (typeof MENTION_FORMATS)[number]

/**
 * Options for `render()`. Parse options apply too: mentions in code are not
 * rendered unless `ignoreCodeBlocks` is `false`, and only the first
 * `maxMentions` mentions are.
 */
export interface MentionRenderOptions extends MentionParseOptions {
  /**
   * The output format. Default `'html'`, the one format whose output is safe
   * to insert into a page. An unknown format throws a `TypeError`.
   */
  format?: MentionFormat

  /**
   * Builds the link URL for a mention (used by `html` and `markdown`). Encode
   * what you interpolate: `(m) => '/users/' + encodeURIComponent(m.id ?? m.handle)`.
   *
   * Only `http:`/`https:` and relative URLs are used. Any other result — a
   * `javascript:` or `data:` URL, an empty string, or a URL containing
   * whitespace or control characters — renders that mention WITHOUT a link.
   * Without `urlTemplate`, no mention is linked.
   */
  urlTemplate?: (match: MentionMatch) => string
}

/**
 * A mentions provider. Bond one (e.g. `@molecule/api-mentions-default`) with
 * `setProvider()`.
 */
export interface MentionsProvider {
  /** The provider's name, e.g. `'default'`. */
  readonly name: string

  /**
   * Finds the mentions in a text.
   *
   * @param text - The text to scan.
   * @param options - Result limit and code-block handling.
   * @returns The mentions in text order, never overlapping.
   */
  parse(text: string, options?: MentionParseOptions): MentionMatch[]

  /**
   * Lists the distinct handles mentioned in a text, lowercased, in order of
   * first appearance. A structured mention contributes its id.
   *
   * @param text - The text to scan.
   * @param options - Result limit (distinct handles) and code-block handling.
   * @returns The distinct lowercased handles.
   */
  extractHandles(text: string, options?: MentionParseOptions): string[]

  /**
   * Renders the mentions in a text as links (`html`, `markdown`) or readable
   * text (`plain`).
   *
   * @param text - The text to render.
   * @param options - Output format, link URLs and parse options.
   * @returns The rendered text.
   */
  render(text: string, options?: MentionRenderOptions): string
}
