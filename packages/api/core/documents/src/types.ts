/**
 * Type definitions for the documents core interface.
 *
 * @module
 */

/**
 * A block type. The named types are the ones every provider builds from
 * `text` alone; any other provider block type (Notion: `to_do`, `toggle`,
 * `image`, `table`, …) is also accepted, but is written from `raw`.
 */
export type DocumentBlockType =
  | 'paragraph'
  | 'heading_1'
  | 'heading_2'
  | 'heading_3'
  | 'bulleted_list_item'
  | 'numbered_list_item'
  | 'code'
  | 'quote'
  | 'divider'
  | 'callout'
  | (string & Record<never, never>)

/**
 * One block of page content: a paragraph, a heading, a list item, a code
 * block, …. Reads fill every field the provider has; writes take `type` plus
 * `text` (and `language` for `code`).
 */
export interface DocumentBlock {
  /** The provider's block id. Set on reads; ignored on writes (the provider assigns ids). */
  id?: string
  /** The block type, e.g. `'paragraph'`, `'heading_2'`, `'code'`, `'divider'`. */
  type: DocumentBlockType
  /**
   * The block's text as plain text (formatting such as bold or links is not
   * included). `divider` has none.
   */
  text?: string
  /** The language of a `code` block (e.g. `'typescript'`). */
  language?: string
  /**
   * The provider's own block object, unchanged. Reads always set it. On a
   * write it carries what `text` cannot: formatting, colors, icons, and every
   * block type outside the named ones.
   */
  raw?: Record<string, unknown>
}

/** A page (or, in search results, a database) as stored by the provider. */
export interface DocumentPage {
  /** The provider's stable id. */
  id: string
  /** The page title as plain text (`''` when the page has none). */
  title: string
  /** A link that opens the page in the provider's UI. */
  url?: string
  /** The id of the page or database that contains this page; absent at the workspace top level. */
  parentId?: string
  /** Whether the page is archived (in the trash). */
  archived?: boolean
  /**
   * The page's properties in the provider's own shape (Notion: property
   * values keyed by property name). The same shape is accepted by
   * `createPage()` / `updatePage()`.
   */
  properties?: Record<string, unknown>
  /** When the page was created, as an ISO 8601 timestamp. */
  createdAt?: string
  /** When the page was last edited, as an ISO 8601 timestamp. */
  updatedAt?: string
}

/** The fields of a new page. */
export interface CreatePageParams {
  /** The id of the page or database the new page goes in. */
  parentId: string
  /** Whether `parentId` names a page (the default) or a database. */
  parentType?: 'page' | 'database'
  /** The page title as plain text. */
  title: string
  /**
   * Property values in the provider's shape. Only a database parent has
   * properties beyond the title; the title itself always comes from `title`.
   */
  properties?: Record<string, unknown>
  /** The page's initial content, in order. */
  blocks?: DocumentBlock[]
}

/**
 * The fields to change on a page. An omitted field keeps its value; only the
 * properties named in `properties` are written.
 */
export interface UpdatePageParams {
  /** The new title as plain text. */
  title?: string
  /** Property values to write, in the provider's shape. */
  properties?: Record<string, unknown>
  /** `true` archives the page, `false` restores it. */
  archived?: boolean
}

/** Paging for {@link DocumentsProvider.getBlocks}. */
export interface GetBlocksOptions {
  /** The page size. Providers clamp it to their own maximum. */
  limit?: number
  /** The `nextCursor` of the previous page. Opaque: never build one. */
  cursor?: string
}

/** One page of blocks. */
export interface DocumentBlockList {
  /** The blocks on this page, in document order. */
  blocks: DocumentBlock[]
  /** Pass this back as `cursor` for the next page; absent on the last page. */
  nextCursor?: string
}

/** Filter and paging for {@link DocumentsProvider.search}. */
export interface SearchOptions {
  /** Only pages, or only databases. Without it, results mix both. */
  filter?: 'page' | 'database'
  /** The page size. Providers clamp it to their own maximum. */
  limit?: number
  /** The `nextCursor` of the previous page. Opaque: never build one. */
  cursor?: string
}

/** Filter, sort and paging for {@link DocumentsProvider.queryDatabase}. */
export interface QueryDatabaseOptions {
  /** A filter in the provider's own shape (Notion: a database query filter object). */
  filter?: Record<string, unknown>
  /** Sorts in the provider's own shape (Notion: `[{ property, direction }]`). */
  sorts?: Record<string, unknown>[]
  /** The page size. Providers clamp it to their own maximum. */
  limit?: number
  /** The `nextCursor` of the previous page. Opaque: never build one. */
  cursor?: string
}

/** One page of pages (search results or database rows). */
export interface DocumentPageList {
  /** The pages on this page of results. */
  items: DocumentPage[]
  /** Pass this back as `cursor` for the next page; absent on the last page. */
  nextCursor?: string
}

/**
 * The interface every documents bond implements.
 *
 * Not found and failure are kept apart: `getPage()` resolves `null` for a page
 * that does not exist, while every method throws when the provider gives no
 * usable answer (not configured, unreachable, rate limited, rejected).
 */
export interface DocumentsProvider {
  /** The provider's name (e.g. `'notion'`). */
  readonly name: string

  /**
   * Reads one page.
   *
   * @param id - The page's id.
   * @returns The page, or `null` when no accessible page has that id.
   */
  getPage(id: string): Promise<DocumentPage | null>

  /**
   * Creates a page, with its initial content.
   *
   * @param params - The parent, title, properties and blocks.
   * @returns The created page.
   */
  createPage(params: CreatePageParams): Promise<DocumentPage>

  /**
   * Changes a page's title, properties or archived state.
   *
   * @param id - The page's id.
   * @param params - The fields to change.
   * @returns The page after the update.
   */
  updatePage(id: string, params: UpdatePageParams): Promise<DocumentPage>

  /**
   * Archives a page. Resolves once it is archived, including when it already was.
   *
   * @param id - The page's id.
   */
  archivePage(id: string): Promise<void>

  /**
   * Reads a page's top-level blocks, in order, one page of results at a time.
   *
   * @param pageId - The page's id (a block id reads that block's children).
   * @param options - Paging.
   * @returns One page of blocks, with `nextCursor` when more remain.
   */
  getBlocks(pageId: string, options?: GetBlocksOptions): Promise<DocumentBlockList>

  /**
   * Appends blocks to the end of a page.
   *
   * @param pageId - The page's id (a block id appends children to that block).
   * @param blocks - The blocks to append, in order.
   * @returns The created blocks, with their ids.
   */
  appendBlocks(pageId: string, blocks: readonly DocumentBlock[]): Promise<DocumentBlock[]>

  /**
   * Searches page and database titles.
   *
   * @param query - The text to look for; `''` lists everything accessible.
   * @param options - Filter and paging.
   * @returns One page of results, with `nextCursor` when more remain.
   */
  search(query: string, options?: SearchOptions): Promise<DocumentPageList>

  /**
   * Lists the pages (rows) of a database. Optional: not every provider has databases.
   *
   * @param databaseId - The database's id.
   * @param options - Filter, sorts and paging in the provider's shape.
   * @returns One page of rows, with `nextCursor` when more remain.
   */
  queryDatabase?(databaseId: string, options?: QueryDatabaseOptions): Promise<DocumentPageList>
}
