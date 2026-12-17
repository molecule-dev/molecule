/**
 * Short-links bond accessor and convenience functions.
 *
 * Bond packages (e.g. `@molecule/api-short-links-database`) export a
 * `provider`; the application bonds it with `setProvider()` at startup and
 * calls the convenience functions below, which delegate to it.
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
  CreateShortLinkInput,
  ListShortLinksOptions,
  ShortLink,
  ShortLinkClickInput,
  ShortLinksProvider,
} from './types.js'

/** The bond category short-links providers are registered under. */
export const BOND_TYPE = 'short-links'
expectBond(BOND_TYPE)

/**
 * Registers a short-links provider as the active singleton. Called once during
 * application startup with a bond package's `provider`.
 *
 * @param provider - The short-links provider implementation to bond.
 */
export const setProvider = (provider: ShortLinksProvider): void => {
  bond(BOND_TYPE, provider)
}

/**
 * Retrieves the bonded short-links provider, or `undefined` when none is
 * bonded. Use `requireProvider()` (or the convenience functions) on paths
 * that need one.
 *
 * @returns The bonded provider, or `undefined`.
 */
export const getProvider = (): ShortLinksProvider | undefined => {
  return bondGet<ShortLinksProvider>(BOND_TYPE)
}

/**
 * Checks whether a short-links provider is currently bonded.
 *
 * @returns `true` if a short-links provider is bonded.
 */
export const hasProvider = (): boolean => {
  return isBonded(BOND_TYPE)
}

/**
 * Retrieves the bonded short-links provider, throwing if none is bonded.
 *
 * @returns The bonded provider.
 * @throws {Error} If no short-links provider has been bonded.
 */
export const requireProvider = (): ShortLinksProvider => {
  try {
    return bondRequire<ShortLinksProvider>(BOND_TYPE)
  } catch (error) {
    throw new Error(
      "Short-links provider not configured. Bond one at startup with setProvider(provider) from a bond such as '@molecule/api-short-links-database'.",
      { cause: error },
    )
  }
}

/**
 * Creates a short link with the bonded provider.
 *
 * @param input - The target URL plus optional custom code, title, owner, expiry and metadata.
 * @returns The created link.
 * @throws {ShortLinkError} On invalid input (400) or a taken custom code (409).
 * @throws {Error} If no short-links provider has been bonded.
 */
export const createShortLink = async (input: CreateShortLinkInput): Promise<ShortLink> => {
  return requireProvider().create(input)
}

/**
 * Resolves a code for a redirect with the bonded provider, counting the click.
 * Returns `null` (and counts nothing) for an unknown, malformed, inactive or
 * expired code — answer `404` then.
 *
 * @param code - The short code from the request path.
 * @param click - Optional request details (referrer, user agent, country) to record.
 * @returns The link, or `null`.
 * @throws {Error} If no short-links provider has been bonded.
 */
export const resolveShortLink = async (
  code: string,
  click?: ShortLinkClickInput,
): Promise<ShortLink | null> => {
  return requireProvider().resolve(code, click)
}

/**
 * Reads a link by code with the bonded provider, without counting a click.
 * Returns inactive and expired links too.
 *
 * @param code - The short code.
 * @returns The link, or `null` when no link has this code.
 * @throws {Error} If no short-links provider has been bonded.
 */
export const getShortLink = async (code: string): Promise<ShortLink | null> => {
  return requireProvider().getByCode(code)
}

/**
 * Lists links with the bonded provider, newest first.
 *
 * @param options - Optional owner filter and pagination.
 * @returns The matching links.
 * @throws {ShortLinkError} `invalid_input` when `createdBy` is passed as `undefined`.
 * @throws {Error} If no short-links provider has been bonded.
 */
export const listShortLinks = async (options?: ListShortLinksOptions): Promise<ShortLink[]> => {
  return requireProvider().list(options)
}

/**
 * Deactivates a link with the bonded provider so it no longer resolves.
 *
 * @param code - The short code.
 * @throws {ShortLinkError} `not_found` (404) when no link has this code.
 * @throws {Error} If no short-links provider has been bonded.
 */
export const deactivateShortLink = async (code: string): Promise<void> => {
  return requireProvider().deactivate(code)
}

/**
 * Permanently deletes a link and its recorded clicks with the bonded provider.
 *
 * @param code - The short code.
 * @throws {ShortLinkError} `not_found` (404) when no link has this code.
 * @throws {Error} If no short-links provider has been bonded.
 */
export const deleteShortLink = async (code: string): Promise<void> => {
  return requireProvider().delete(code)
}
