/**
 * Confluence Cloud documents provider for molecule.dev.
 *
 * @see https://developer.atlassian.com/cloud/confluence/rest/v2/intro/
 *
 * @example
 * ```typescript
 * import { createPage, getBlocks, getPage, setProvider } from '@molecule/api-documents'
 * import { provider } from '@molecule/api-documents-confluence'
 *
 * setProvider(provider) // reads CONFLUENCE_* env vars on each call
 *
 * const page = await createPage({
 *   parentId: process.env.CONFLUENCE_REPORTS_PAGE_ID!,
 *   title: 'Weekly report 2026-12-14',
 *   blocks: [
 *     { type: 'heading_2', text: 'Summary' },
 *     { type: 'paragraph', text: 'Signups are up 12%.' },
 *   ],
 * })
 * const found = await getPage(page.id)
 * const { blocks } = await getBlocks(page.id, { limit: 50 })
 * console.log(found?.id, blocks.length)
 * ```
 *
 * @example
 * ```typescript
 * // Lists, callouts, raw storage tables, search, and page updates:
 * import {
 *   appendBlocks,
 *   createPage,
 *   getBlocks,
 *   getPage,
 *   search,
 *   setProvider,
 *   updatePage,
 * } from '@molecule/api-documents'
 * import { provider } from '@molecule/api-documents-confluence'
 *
 * // Bond Confluence once at startup (reads CONFLUENCE_* on each call).
 * setProvider(provider)
 *
 * // A page under a parent page your server chose. Ids are the number after
 * // /pages/ in a page's URL.
 * const page = await createPage({
 *   parentId: process.env.CONFLUENCE_REPORTS_PAGE_ID!,
 *   title: 'Weekly report 2026-12-14', // unique within the space
 *   blocks: [
 *     { type: 'heading_2', text: 'Summary' },
 *     { type: 'paragraph', text: 'Signups <b>up</b> & rising' }, // escaped: shown as typed
 *     { type: 'numbered_list_item', text: 'Checkout fixed on Safari' },
 *     { type: 'numbered_list_item', text: 'Signups up 12%' }, // same list as the item before
 *     { type: 'code', language: 'typescript', text: 'const ok = true' },
 *     { type: 'callout', text: 'Numbers are preliminary.' }, // an info panel
 *   ],
 * })
 *
 * // Blocks beyond the text types are written from their storage format.
 * await appendBlocks(page.id, [
 *   { type: 'table', raw: { storage: '<table><tbody><tr><td>Q4</td><td>12%</td></tr></tbody></table>' } },
 * ])
 *
 * const found = await getPage(page.id) // null when missing or not visible
 * const { blocks, nextCursor } = await getBlocks(page.id, { limit: 100 })
 * const { items } = await search('weekly report', { filter: 'page' })
 * await updatePage(page.id, { title: 'Weekly report 2026-12-14 (final)' })
 * ```
 * @remarks
 * - **Zero dependencies — talks to Confluence with the runtime's global
 *   `fetch`**: REST API v2 at `https://<CONFLUENCE_DOMAIN>/wiki/api/v2`
 *   (`GET`/`PUT`/`DELETE /pages/{id}`, `POST /pages`, `PUT /pages/{id}/title`,
 *   `GET /spaces/{id}`) and, for search, the CQL endpoint of REST API v1
 *   (`GET /wiki/rest/api/search`; v2 has no search). HTTP Basic auth of
 *   `CONFLUENCE_EMAIL:CONFLUENCE_API_TOKEN` in the `Authorization` header
 *   (never the URL), 15 s timeout, redirects refused.
 * - **Configuration is lazy and env-driven**, read on EACH call, never at
 *   import time: `CONFLUENCE_DOMAIN`, `CONFLUENCE_EMAIL`,
 *   `CONFLUENCE_API_TOKEN` (required), `CONFLUENCE_SPACE_ID` and
 *   `CONFLUENCE_BASE_URL` (optional). A missing value throws a tagged 503
 *   `config.notConfigured` error naming the variable; a malformed one throws
 *   the same tag without echoing the value. `CONFLUENCE_DOMAIN` is a bare
 *   hostname (`your-site.atlassian.net`): a scheme, path, port or
 *   credentials are refused, so the token only goes to that host.
 *   `CONFLUENCE_BASE_URL` replaces the whole v2 base and must end in
 *   `/api/v2`; search uses `/rest/api` beside it (an egress proxy, a test
 *   double, or the Atlassian API gateway that scoped tokens use).
 * - **`CONFLUENCE_SPACE_ID` confines the bond to one space**: `search()`
 *   looks only in it, `getPage()` reads a page in another space as `null`,
 *   and every other method refuses one with `ConfluenceApiError` code
 *   `PAGE_OUTSIDE_SPACE`. It is the space's numeric id, not its key. Unset,
 *   the bond reaches every space the account can see.
 * - **Ids** are Confluence's numeric page ids, as strings (`'123456789'`, the
 *   number after `/pages/` in a page URL). Anything else throws a
 *   `TypeError` naming the argument, except in `getPage()`, which resolves
 *   `null`. Confluence answers 404 both for a missing page and for one the
 *   account cannot see; `getPage()` returns `null` for both.
 * - **Pages:** `title` is required, one line, at most 255 characters, and
 *   unique within a space — Confluence rejects a second page with the same
 *   title in a space (`ConfluenceApiError`, status 400). Confluence pages
 *   have no properties besides the title: a non-empty `properties` throws a
 *   `TypeError`, and pages are never read with `properties`. Pages cannot be
 *   created in a database (`parentType: 'database'` throws). `createPage()`
 *   reads the parent page first, to place the new page in its space.
 * - **Blocks are the top-level elements of the page body** (Confluence's
 *   XHTML storage format), so they have no `id`: `getBlocks()` takes a page
 *   id only, and `appendBlocks()` returns the blocks as written, without ids.
 *   `raw` is `{ storage }`, the block's storage format. Reads: `<p>` →
 *   `paragraph`, `<h1>`–`<h6>` → `heading_1`–`heading_6`, each `<li>` of a
 *   `<ul>` / `<ol>` → `bulleted_list_item` / `numbered_list_item` (nested
 *   lists stay in its `raw`, not its `text`), `<blockquote>` → `quote`,
 *   `<hr>` → `divider`, the code macro → `code` (with `language`), the
 *   info / note / tip / warning / panel macros → `callout`; other macros read
 *   as `macro:<name>` and other elements as their tag name (`table`,
 *   `ac:layout`, …), with their plain text as `text` when they show any.
 * - **Writes escape text strictly.** `text` of `paragraph`,
 *   `heading_1`–`heading_6`, the list items, `quote` and `callout` is
 *   escaped (`&`, `<`, `>`, `"`, `'`), line breaks become `<br />`, and
 *   characters XML cannot hold become U+FFFD; `code` text goes in CDATA with
 *   any `]]>` split, so untrusted text can never become markup, a macro or
 *   a script. Consecutive list items of one kind share a list, and
 *   `appendBlocks()` continues a list the page ends with (a numbered list
 *   keeps counting). `code` takes `language` (trimmed, lower-cased); a new
 *   `callout` is an info panel. With `raw` of the same type, the element is
 *   written unchanged unless `text` differs from the text it shows; then its
 *   attributes and macro parameters are kept and its content is replaced.
 *   Other types are written from `raw.storage` verbatim — it must be one
 *   well-formed element and is NOT escaped, so never build it from untrusted
 *   input.
 * - **Writes are version-checked.** `appendBlocks()` reads the page and
 *   writes the whole body back as the next version, in one request; if the
 *   page changed in between, Confluence rejects the write
 *   (`ConfluenceApiError`) and nothing is overwritten — call it again.
 *   Every block is checked before the first request. An archived page
 *   cannot be appended to or renamed (`ConfluenceApiError` code
 *   `PAGE_ARCHIVED`); restore it first.
 * - **Archiving:** `archivePage()` moves the page to the trash (never
 *   purges it) and resolves when it already was archived.
 *   `updatePage({ archived: false })` restores a trashed page. `archived`
 *   reads `true` for a page in the trash or archived in Confluence.
 * - **Search:** `search()` matches titles that contain every word of the
 *   query, in any order. Confluence matches whole words (with stemming), not
 *   parts of words. Each word goes into CQL as an escaped exact-phrase match,
 *   so quotes, `*`, `?`, `~`, `AND`, `OR` and the like in user input are
 *   plain text. `''` lists every page and database, most recently modified
 *   first; a query of only punctuation matches nothing (no request). At most
 *   500 characters and 32 words. Results carry `id`, `title`, `url`,
 *   `archived` and `updatedAt`. `filter: 'database'` finds Confluence
 *   databases; there is no `queryDatabase()` (database rows are not in the
 *   REST API), so the core's `queryDatabase()` throws.
 * - **Paging:** `getBlocks()` returns 100 blocks by default (`limit` up to
 *   1,000); its cursor is tied to the page version, and reading on after the
 *   page changed throws `ConfluenceApiError` code `PAGE_CHANGED` — start
 *   again from the first page. `search()` clamps `limit` to 100 and pages
 *   with Confluence's own cursor.
 * - **No answer throws `ConfluenceApiError`** — a non-2xx response (401 for
 *   a bad email or token, 403 for a missing permission, 404 for a missing or
 *   invisible page, 400 for a rejected title or body, 409 when the space
 *   requires approval to publish, 429 when rate limited), a network failure,
 *   a timeout, an unexpected body, or one of the bond's own refusals —
 *   carrying `status` and `code`, after reporting it through
 *   `trackBondFailure`. It is deliberately NOT tagged with `statusCode` /
 *   `errorKey`, so the API middleware returns its generic 500.
 *
 * @module
 */

export * from './blocks.js'
export * from './browser-guard.js'
export * from './client.js'
export * from './config.js'
export * from './cql.js'
export * from './ids.js'
export * from './mapping.js'
export * from './provider.js'
export * from './secrets.js'
export * from './storage.js'
export * from './types.js'
