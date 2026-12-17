/**
 * `TiersUpgradeSection`'s own context registration — an internal module the
 * package barrel does not export.
 *
 * Uses the same DOM-ancestor context pattern as `container-context.ts` so
 * projected children inside `<mol-tiers-upgrade-section layout="custom">` can
 * read live billing state and actions via `useTiersUpgrade()` with zero
 * `TemplateRef`/`render*` inputs.
 *
 * @module
 */

import { createDomContext } from '@molecule/app-ui-angular'

import type { TiersUpgradeContextValue } from './types.js'

/** React's `TiersUpgradeContext`, in the rendered tree. */
export const tiersUpgradeDomContext =
  createDomContext<TiersUpgradeContextValue>('TiersUpgradeContext')

/**
 * Registers the tiers-upgrade context on `TiersUpgradeSection`'s host element.
 *
 * @param host - The section's host element.
 * @param value - Live getter-backed context value exposing state and actions.
 * @returns A function that removes the registration (call on destroy).
 */
export function provideTiersUpgradeContext(
  host: Element,
  value: TiersUpgradeContextValue,
): () => void {
  tiersUpgradeDomContext.provide(host, value)
  return () => {
    tiersUpgradeDomContext.remove(host)
  }
}
