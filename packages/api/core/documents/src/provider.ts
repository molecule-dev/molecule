/**
 * Documents bond accessor and convenience functions.
 *
 * Bond packages (e.g. `@molecule/api-documents-notion`) export a `provider`;
 * the application bonds it with `setProvider()` at startup and calls the
 * convenience functions, which delegate to the bonded provider.
 *
 * @module
 */

import {
  bond,
  expectBond,
  get as bondGet,
  isBonded,
  require as bondRequire,
} from '@molecule/api-bond'

import type {
  CreatePageParams,
  DocumentBlock,
  DocumentBlockList,
  DocumentPage,
  DocumentPageList,
  DocumentsProvider,
  GetBlocksOptions,
  QueryDatabaseOptions,
  SearchOptions,
  UpdatePageParams,
} from './types.js'

/** The bond category documents providers are registered under. */
export const BOND_TYPE = 'documents'
expectBond(BOND_TYPE)

/**
 * Registers a documents provider as the active singleton. Called once during
 * application startup with a bond package's `provider`.
 *
 * @param provider - The documents provider implementation to bond.
 */
export const setProvider = (provider: DocumentsProvider): void => {
  bond(BOND_TYPE, provider)
}

/**
 * Retrieves the bonded documents provider, or `undefined` when none is
 * bonded. Use `requireProvider()` (or a convenience function) on paths that
 * must reach the provider.
 *
 * @returns The bonded provider, or `undefined`.
 */
export const getProvider = (): DocumentsProvider | undefined => {
  return bondGet<DocumentsProvider>(BOND_TYPE)
}

/**
 * Checks whether a documents provider is currently bonded.
 *
 * @returns `true` if a provider is bonded.
 */
export const hasProvider = (): boolean => {
  return isBonded(BOND_TYPE)
}

/**
 * Retrieves the bonded documents provider, throwing if none is bonded.
 *
 * @returns The bonded provider.
 * @throws {Error} If no documents provider has been bonded.
 */
export const requireProvider = (): DocumentsProvider => {
  return bondRequire<DocumentsProvider>(BOND_TYPE)
}

/**
 * Reads one page through the bonded provider.
 *
 * @param id - The page's id.
 * @returns The page, or `null` when no accessible page has that id.
 * @throws {Error} If no provider has been bonded or the provider could not answer.
 */
export const getPage = async (id: string): Promise<DocumentPage | null> => {
  return requireProvider().getPage(id)
}

/**
 * Creates a page, with its initial content, through the bonded provider.
 *
 * @param params - The parent, title, properties and blocks.
 * @returns The created page.
 * @throws {Error} If no provider has been bonded, the input is invalid, or the provider rejected it.
 */
export const createPage = async (params: CreatePageParams): Promise<DocumentPage> => {
  return requireProvider().createPage(params)
}

/**
 * Changes a page's title, properties or archived state through the bonded
 * provider. Only the fields present are written.
 *
 * @param id - The page's id.
 * @param params - The fields to change.
 * @returns The page after the update.
 * @throws {Error} If no provider has been bonded, no page has that id, or the provider rejected it.
 */
export const updatePage = async (id: string, params: UpdatePageParams): Promise<DocumentPage> => {
  return requireProvider().updatePage(id, params)
}

/**
 * Archives a page through the bonded provider. Resolves once it is archived,
 * including when it already was.
 *
 * @param id - The page's id.
 * @throws {Error} If no provider has been bonded, no page has that id, or the provider rejected it.
 */
export const archivePage = async (id: string): Promise<void> => {
  return requireProvider().archivePage(id)
}

/**
 * Reads one page of a page's top-level blocks, in order, through the bonded
 * provider.
 *
 * @param pageId - The page's id (a block id reads that block's children).
 * @param options - Paging.
 * @returns One page of blocks, with `nextCursor` when more remain.
 * @throws {Error} If no provider has been bonded, no page has that id, or the provider could not answer.
 */
export const getBlocks = async (
  pageId: string,
  options?: GetBlocksOptions,
): Promise<DocumentBlockList> => {
  return requireProvider().getBlocks(pageId, options)
}

/**
 * Appends blocks to the end of a page through the bonded provider.
 *
 * @param pageId - The page's id (a block id appends children to that block).
 * @param blocks - The blocks to append, in order.
 * @returns The created blocks, with their ids.
 * @throws {Error} If no provider has been bonded, a block is invalid, no page has that id, or the provider rejected it.
 */
export const appendBlocks = async (
  pageId: string,
  blocks: readonly DocumentBlock[],
): Promise<DocumentBlock[]> => {
  return requireProvider().appendBlocks(pageId, blocks)
}

/**
 * Searches page and database titles through the bonded provider.
 *
 * @param query - The text to look for; `''` lists everything accessible.
 * @param options - Filter and paging.
 * @returns One page of results, with `nextCursor` when more remain.
 * @throws {Error} If no provider has been bonded or the provider could not answer.
 */
export const search = async (query: string, options?: SearchOptions): Promise<DocumentPageList> => {
  return requireProvider().search(query, options)
}

/**
 * Lists the pages (rows) of a database through the bonded provider.
 *
 * @param databaseId - The database's id.
 * @param options - Filter, sorts and paging in the provider's shape.
 * @returns One page of rows, with `nextCursor` when more remain.
 * @throws {Error} If no provider has been bonded, the bonded provider has no
 *   databases, or the provider could not answer.
 */
export const queryDatabase = async (
  databaseId: string,
  options?: QueryDatabaseOptions,
): Promise<DocumentPageList> => {
  const provider = requireProvider()
  if (typeof provider.queryDatabase !== 'function') {
    throw new Error(
      `The bonded documents provider '${provider.name}' does not support queryDatabase(); ` +
        'list its pages with search() instead, or bond a provider that has databases.',
    )
  }
  return provider.queryDatabase(databaseId, options)
}
