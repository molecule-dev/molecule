/**
 * Headless CMS bond accessor and convenience functions.
 *
 * Bond packages (e.g. `@molecule/api-cms-sanity`,
 * `@molecule/api-cms-contentful`) export a `provider`; the application bonds
 * it with `setProvider()` at startup and reads content with `getEntry()`,
 * `getEntryBySlug()` and `listEntries()`.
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
  CmsEntry,
  CmsGetEntryBySlugOptions,
  CmsGetEntryOptions,
  CmsListResult,
  CmsProvider,
  CmsQueryOptions,
} from './types.js'

/** The bond category headless CMS providers are registered under. */
export const BOND_TYPE = 'cms'
expectBond(BOND_TYPE)

/**
 * Registers a headless CMS provider as the active singleton. Called once
 * during application startup with a bond package's `provider`.
 *
 * @param provider - The CMS provider implementation to bond.
 */
export const setProvider = (provider: CmsProvider): void => {
  bond(BOND_TYPE, provider)
}

/**
 * Retrieves the bonded CMS provider, or `undefined` when none is bonded.
 * Use `requireProvider()` (or the read functions) on paths that must read.
 *
 * @returns The bonded CMS provider, or `undefined`.
 */
export const getProvider = (): CmsProvider | undefined => {
  return bondGet<CmsProvider>(BOND_TYPE)
}

/**
 * Checks whether a CMS provider is currently bonded.
 *
 * @returns `true` if a CMS provider is bonded.
 */
export const hasProvider = (): boolean => {
  return isBonded(BOND_TYPE)
}

/**
 * Retrieves the bonded CMS provider, throwing if none is bonded.
 *
 * @returns The bonded CMS provider.
 * @throws {Error} If no CMS provider has been bonded.
 */
export const requireProvider = (): CmsProvider => {
  return bondRequire<CmsProvider>(BOND_TYPE)
}

/**
 * Reads one entry by its ID with the bonded provider.
 *
 * @param id - The entry's ID.
 * @param options - Optional content type check, locale and preview flag.
 * @returns The entry, or `null` when no entry matches.
 * @throws {Error} If no CMS provider has been bonded, or the CMS could not answer.
 */
export const getEntry = async <T = Record<string, unknown>>(
  id: string,
  options?: CmsGetEntryOptions,
): Promise<CmsEntry<T> | null> => {
  return requireProvider().getEntry<T>(id, options)
}

/**
 * Reads one entry of a content type by its slug with the bonded provider.
 *
 * @param contentType - The content type to search.
 * @param slug - The entry's slug.
 * @param options - Optional locale and preview flag.
 * @returns The entry, or `null` when no entry matches.
 * @throws {Error} If no CMS provider has been bonded, or the CMS could not answer.
 */
export const getEntryBySlug = async <T = Record<string, unknown>>(
  contentType: string,
  slug: string,
  options?: CmsGetEntryBySlugOptions,
): Promise<CmsEntry<T> | null> => {
  return requireProvider().getEntryBySlug<T>(contentType, slug, options)
}

/**
 * Lists one page of entries of a content type with the bonded provider.
 *
 * @param options - The content type plus optional locale, preview flag,
 *   equality filters, sort order and paging.
 * @returns The page of entries, with the total match count when known.
 * @throws {Error} If no CMS provider has been bonded, an option is invalid,
 *   or the CMS could not answer.
 */
export const listEntries = async <T = Record<string, unknown>>(
  options: CmsQueryOptions,
): Promise<CmsListResult<T>> => {
  return requireProvider().listEntries<T>(options)
}
