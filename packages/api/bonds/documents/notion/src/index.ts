/**
 * Notion documents provider for molecule.dev.
 *
 * @see https://developers.notion.com/reference/intro
 *
 * @example
 * ```typescript
 * import { createPage, getBlocks, getPage, setProvider } from '@molecule/api-documents'
 * import { provider } from '@molecule/api-documents-notion'
 *
 * setProvider(provider) // reads NOTION_API_KEY on each request
 *
 * const page = await createPage({
 *   parentId: process.env.NOTION_REPORTS_PAGE_ID!,
 *   title: 'Weekly report',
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
 * // Database rows, raw Notion blocks, search, and filtered queries:
 * import {
 *   appendBlocks,
 *   createPage,
 *   getBlocks,
 *   getPage,
 *   queryDatabase,
 *   search,
 *   setProvider,
 * } from '@molecule/api-documents'
 * import { provider } from '@molecule/api-documents-notion'
 *
 * // Bond Notion once at startup (reads NOTION_API_KEY on each request).
 * setProvider(provider)
 *
 * // A page under a parent page shared with the integration. Ids may be
 * // dashed, undashed, or the page's notion.so URL.
 * const page = await createPage({
 *   parentId: process.env.NOTION_REPORTS_PAGE_ID!,
 *   title: 'Weekly report',
 *   blocks: [
 *     { type: 'heading_2', text: 'Summary' },
 *     { type: 'paragraph', text: 'Signups are up 12%.' },
 *     { type: 'code', language: 'ts', text: 'const ok = true' }, // → typescript
 *   ],
 * })
 *
 * // A row in a database: properties use Notion's property-value shapes.
 * await createPage({
 *   parentId: process.env.NOTION_TASKS_DATABASE_ID!,
 *   parentType: 'database',
 *   title: 'Fix Safari checkout', // fills the database's title column, whatever its name
 *   properties: {
 *     Status: { status: { name: 'In progress' } },
 *     Due: { date: { start: '2026-12-20' } },
 *   },
 * })
 *
 * // Block types beyond the text ones are written from Notion's own object.
 * await appendBlocks(page.id, [
 *   {
 *     type: 'to_do',
 *     raw: { to_do: { rich_text: [{ type: 'text', text: { content: 'Ship it' } }], checked: false } },
 *   },
 * ])
 *
 * const found = await getPage(page.id) // null when missing or not shared
 * const { blocks } = await getBlocks(page.id, { limit: 100 })
 * const { items } = await search('Weekly', { filter: 'page' })
 * const done = await queryDatabase(process.env.NOTION_TASKS_DATABASE_ID!, {
 *   filter: { property: 'Status', status: { equals: 'Done' } },
 * })
 * ```
 * @remarks
 * - **Zero dependencies — talks to Notion with the runtime's global
 *   `fetch`** at `https://api.notion.com/v1` with `Notion-Version:
 *   2022-06-28`: `GET`/`PATCH /pages/{id}`, `POST /pages`,
 *   `GET`/`PATCH /blocks/{id}/children`, `POST /search` and
 *   `POST /databases/{id}/query`. 15 s timeout, redirects refused, the key in
 *   the `Authorization: Bearer` header (never the URL). `NOTION_BASE_URL`
 *   replaces the whole base, `/v1` included (a proxy or a test double).
 * - **Configuration is lazy and env-driven**: `NOTION_API_KEY` (required;
 *   an internal integration secret or an OAuth access token) and
 *   `NOTION_BASE_URL` are read on EACH request, never at import time. A
 *   missing value throws a tagged 503 `config.notConfigured` error naming the
 *   variable; a malformed one throws the same tag.
 * - **Share pages with the integration.** Notion answers `object_not_found`
 *   both for a page that does not exist and for one the integration was not
 *   added to (page ••• menu → Connections). `getPage()` returns `null` for
 *   both; the other methods throw `NotionApiError` with code
 *   `object_not_found`.
 * - **Ids:** every id argument takes the dashed UUID, the 32 hex characters
 *   without dashes, or a `notion.so` / `notion.site` URL of the page or
 *   database. Anything else throws a `TypeError` naming the argument, except
 *   in `getPage()`, which resolves `null` (no page has that id). Returned ids
 *   are dashed UUIDs.
 * - **Titles:** `title` fills the page's title property — under a page it is
 *   the only property; in a database it is whichever column has the title
 *   type (written through its fixed id `title`). A title value inside
 *   `properties` is dropped in favour of `title` (when given). Under a page
 *   parent, any other property throws a `TypeError` before the request.
 * - **Blocks:** `paragraph`, `heading_1`–`heading_3`, `bulleted_list_item`,
 *   `numbered_list_item`, `quote`, `callout` and `code` are written from
 *   `text`; `divider` takes none. `code` takes `language`, lowercased, with
 *   common short names expanded (`ts`, `js`, `py`, `sh`, `yml`, `md`, …;
 *   default `plain text`). Text longer than Notion's 2,000-character
 *   rich-text limit is split across items, up to 200,000 characters per block
 *   (longer throws a `TypeError`). Other types (`to_do`, `toggle`, `image`,
 *   …) are written from `raw[type]`. With `raw` of the same type, its object
 *   is kept (color, icon, formatting) and `text` replaces its rich text only
 *   when it differs from the text `raw` shows — so blocks read with
 *   `getBlocks()` copy to another page unchanged. Read-only fields of `raw`
 *   (ids, timestamps, parent) are never sent.
 * - **Batches:** Notion accepts 100 blocks per request; `createPage()` sends
 *   the first 100 with the page and appends the rest, and `appendBlocks()`
 *   sends batches in order. Every block is checked before the first request;
 *   if a later batch fails, the earlier ones stay written.
 * - **Reads:** `getBlocks()` returns top-level blocks only (read a block's
 *   nested content with `getBlocks(block.id)`; `raw.has_children` tells you
 *   which have any). A block's `text` is its rich text as plain text, or the
 *   title of a `child_page` / `child_database`; `raw` is the whole Notion
 *   block. A page's `properties` are Notion's property objects, unchanged.
 *   Search results that are databases have the database title as `title` and
 *   its property schema as `properties`.
 * - **`archivePage()`** sets `archived: true` and resolves when the page was
 *   already archived. `updatePage({ archived: false })` restores a page.
 * - **Paging:** `limit` is clamped to 100 (Notion's default and maximum);
 *   `nextCursor` is Notion's `next_cursor`, set only while `has_more`.
 * - **No answer throws `NotionApiError`** — a non-2xx response (401
 *   `unauthorized` for a bad key, 403 `restricted_resource` for a missing
 *   capability, 404 `object_not_found`, 400 `validation_error` for a
 *   rejected filter, property or block, 409 `conflict_error`, 429
 *   `rate_limited`), a network failure, a timeout, or an unexpected body —
 *   carrying `status` and `code`, after reporting it through
 *   `trackBondFailure`. It is deliberately NOT tagged with `statusCode` /
 *   `errorKey`, so the API middleware returns its generic 500.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './client.js'
export * from './config.js'
export * from './ids.js'
export * from './mapping.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'
