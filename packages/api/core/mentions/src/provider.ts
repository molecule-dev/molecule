/**
 * Mentions bond accessor and convenience functions.
 *
 * Bond packages (e.g. `@molecule/api-mentions-default`) export a `provider`;
 * the application bonds it with `setProvider()` at startup and calls
 * `parseMentions()`, `extractMentionHandles()` or `renderMentions()` wherever
 * user text carries `@mentions`.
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
  MentionMatch,
  MentionParseOptions,
  MentionRenderOptions,
  MentionsProvider,
} from './types.js'

/** The bond category mentions providers are registered under. */
export const BOND_TYPE = 'mentions'
expectBond(BOND_TYPE)

/**
 * Registers a mentions provider as the active singleton. Called once during
 * application startup with a bond package's `provider`.
 *
 * @param provider - The mentions provider implementation to bond.
 */
export const setProvider = (provider: MentionsProvider): void => {
  bond(BOND_TYPE, provider)
}

/**
 * Retrieves the bonded mentions provider, or `undefined` when none is bonded.
 *
 * @returns The bonded mentions provider, or `undefined`.
 */
export const getProvider = (): MentionsProvider | undefined => {
  return bondGet<MentionsProvider>(BOND_TYPE)
}

/**
 * Checks whether a mentions provider is currently bonded.
 *
 * @returns `true` if a mentions provider is bonded.
 */
export const hasProvider = (): boolean => {
  return isBonded(BOND_TYPE)
}

/**
 * Retrieves the bonded mentions provider, throwing if none is bonded.
 *
 * @returns The bonded mentions provider.
 * @throws {Error} If no mentions provider has been bonded.
 */
export const requireProvider = (): MentionsProvider => {
  return bondRequire<MentionsProvider>(BOND_TYPE)
}

/**
 * Finds the mentions in a text with the bonded provider.
 *
 * @param text - The text to scan.
 * @param options - Result limit and code-block handling.
 * @returns The mentions in text order, never overlapping.
 * @throws {Error} If no mentions provider has been bonded.
 */
export const parseMentions = (text: string, options?: MentionParseOptions): MentionMatch[] => {
  return requireProvider().parse(text, options)
}

/**
 * Lists the distinct lowercased handles mentioned in a text with the bonded
 * provider — the list to resolve to users and notify.
 *
 * @param text - The text to scan.
 * @param options - Result limit (distinct handles) and code-block handling.
 * @returns The distinct lowercased handles, in order of first appearance.
 * @throws {Error} If no mentions provider has been bonded.
 */
export const extractMentionHandles = (text: string, options?: MentionParseOptions): string[] => {
  return requireProvider().extractHandles(text, options)
}

/**
 * Renders the mentions in a text with the bonded provider.
 *
 * @param text - The text to render.
 * @param options - Output format (default `'html'`), link URLs and parse options.
 * @returns The rendered text.
 * @throws {Error} If no mentions provider has been bonded.
 */
export const renderMentions = (text: string, options?: MentionRenderOptions): string => {
  return requireProvider().render(text, options)
}
