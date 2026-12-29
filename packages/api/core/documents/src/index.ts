/**
 * Documents core interface for molecule.dev.
 *
 * Defines the standard interface for document and knowledge-base providers
 * (Notion, …): pages, their content blocks, title search, and database rows.
 * Publish reports or notes from your app as pages, read a team wiki into your
 * app, or sync records with a database. Bond a concrete provider such as
 * `@molecule/api-documents-notion` with `setProvider()`.
 *
 * @example
 * ```typescript
 * import { createPage, getBlocks, getPage, setProvider } from '@molecule/api-documents'
 * import { provider } from '@molecule/api-documents-notion'
 *
 * setProvider(provider)
 *
 * const page = await createPage({
 *   parentId: process.env.REPORTS_PAGE_ID!,
 *   title: 'Weekly report',
 *   blocks: [
 *     { type: 'heading_2', text: 'Summary' },
 *     { type: 'paragraph', text: 'Signups are up 12%.' },
 *   ],
 * })
 * const found = await getPage(page.id)
 * const { blocks } = await getBlocks(page.id, { limit: 50 })
 * console.log(found?.url, blocks.length)
 * ```
 *
 * @example
 * ```typescript
 * // Full workflow: append, rename, paginate blocks, search, query database, and archive:
 * import {
 *   appendBlocks,
 *   archivePage,
 *   createPage,
 *   getBlocks,
 *   getPage,
 *   queryDatabase,
 *   search,
 *   setProvider,
 *   updatePage,
 * } from '@molecule/api-documents'
 * import type { DocumentBlock } from '@molecule/api-documents'
 * import { provider } from '@molecule/api-documents-notion'
 *
 * // Bond a provider once at startup.
 * setProvider(provider)
 *
 * // Create a page under a parent page your server chose (never a client-sent id).
 * const page = await createPage({
 *   parentId: process.env.REPORTS_PAGE_ID!,
 *   title: 'Weekly report',
 *   blocks: [
 *     { type: 'heading_2', text: 'Summary' },
 *     { type: 'paragraph', text: 'Signups are up 12%.' },
 *     { type: 'bulleted_list_item', text: 'Checkout fixed on Safari' },
 *     { type: 'code', language: 'typescript', text: 'const ok = true' },
 *     { type: 'divider' },
 *   ],
 * })
 * console.log(page.id, page.url)
 *
 * // Add more content later, then rename it.
 * await appendBlocks(page.id, [{ type: 'paragraph', text: 'Update: shipped.' }])
 * await updatePage(page.id, { title: 'Weekly report (final)' })
 *
 * // A missing page is null, not an error: answer 404.
 * const found = await getPage(page.id)
 *
 * // Read every top-level block, page by page.
 * const content: DocumentBlock[] = []
 * let cursor: string | undefined
 * do {
 *   const result = await getBlocks(page.id, { limit: 100, cursor })
 *   content.push(...result.blocks)
 *   cursor = result.nextCursor
 * } while (cursor)
 * const text = content.map((block) => block.text ?? '').join('\n')
 *
 * // Find pages by title.
 * const { items } = await search('Weekly report', { filter: 'page', limit: 10 })
 *
 * // Rows of a database, filtered and sorted in the provider's own shape (Notion here).
 * const rows = await queryDatabase(process.env.TASKS_DATABASE_ID!, {
 *   filter: { property: 'Status', status: { equals: 'Done' } },
 *   sorts: [{ timestamp: 'last_edited_time', direction: 'descending' }],
 *   limit: 50,
 * })
 *
 * await archivePage(page.id)
 * ```
 * @remarks
 * - **SERVER-ONLY.** The provider authenticates with a secret API key; call
 *   it from your API, never from client code. Choose parent pages and
 *   databases on the server — never let a client pick an arbitrary page id
 *   to read, write or archive.
 * - **Blocks written from `text`:** `paragraph`, `heading_1`–`heading_3`,
 *   `bulleted_list_item`, `numbered_list_item`, `quote`, `callout` and
 *   `code` (with `language`) take plain `text`; `divider` takes none. Any
 *   other block type (Notion `to_do`, `toggle`, `image`, …) is written from
 *   `raw`, the provider's own block object — for example one read with
 *   `getBlocks()`. Reads always fill `raw`, so a block read from one page can
 *   be appended to another; changing its `text` replaces its text (dropping
 *   that block's formatting) and keeps the rest.
 * - **`text` is plain.** Reads join the block's text runs without formatting
 *   (bold, links). Long text is fine: providers split it to fit their limits.
 * - **Only top-level blocks.** `getBlocks(pageId)` returns a page's direct
 *   children. A block with nested content (a toggle, an indented list) has
 *   its own children: read them with `getBlocks(block.id)`.
 * - **`properties` are the provider's own shape**, read and written
 *   unchanged (Notion: property values keyed by property name, such as
 *   `{ Status: { status: { name: 'Done' } } }`). Only database pages have
 *   properties beyond the title; the title is always set with `title`.
 * - **Not found is `null`, failure throws.** `getPage()` resolves `null` for
 *   a missing page. `updatePage()`, `archivePage()`, `getBlocks()` and
 *   `appendBlocks()` on a missing page throw. Everything throws when the
 *   provider gives no usable answer (not configured, unreachable, rate
 *   limited, rejected). `archivePage()` resolves when the page is archived,
 *   including when it already was.
 * - **Writes are not atomic.** `createPage()` with many blocks and
 *   `appendBlocks()` may take several requests; if one fails, the blocks
 *   before it are already written. Every block is checked before the first
 *   request, so a malformed block never leaves half a page.
 * - **Search mixes pages and databases** unless you pass `filter`. Pass
 *   `filter: 'page'` before reading results' blocks.
 * - **`queryDatabase()` is optional.** It throws when the bonded provider has
 *   no databases; check `requireProvider().queryDatabase` to branch.
 * - **Paging:** pass `nextCursor` back as `cursor` until it is absent. It is
 *   opaque — never build one. Keep the same query and filters between pages.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './types.js'
