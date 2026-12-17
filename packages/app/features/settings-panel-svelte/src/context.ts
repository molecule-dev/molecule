/**
 * Contexts published by `@molecule/app-settings-panel-svelte` components:
 * - `SettingsPanelContext` (`SettingsContainer`) — publishes `onClose` so
 *   sections that dismiss the panel (logout, delete account) read it without
 *   explicit prop threading.
 * - `TiersUpgradeContext` (`TiersUpgradeSection`) — publishes live billing
 *   state and checkout/cancel actions so `layout="custom"` children compose
 *   freely without `render*` or extra `Snippet` props.
 *
 * @module
 */

import { getContext } from 'svelte'

import type { Tier, TierPrice } from './types.js'

/** What the nearest `SettingsContainer` provides through context. */
export interface SettingsPanelContextValue {
  /** Dismisses the settings panel. */
  onClose: () => void
}

/**
 * The Svelte context key for the settings-panel context. `SettingsContainer`
 * provides the value with `setContext(SettingsPanelContext, …)` during its
 * initialization.
 */
export const SettingsPanelContext: symbol = Symbol('molecule-settings-panel')

/**
 * Reads the `onClose` handler exposed by the parent `SettingsContainer`.
 * Throws if used outside the container so component misuse is loud. Reads
 * Svelte context, so it is only legal during component initialization.
 *
 * @returns The container's context value.
 * @throws {Error} When rendered outside a `SettingsContainer`.
 */
export function useSettingsPanelContext(): SettingsPanelContextValue {
  const value = getContext<SettingsPanelContextValue | undefined>(SettingsPanelContext)
  if (!value) {
    throw new Error(
      'Settings panel section components must be rendered inside <SettingsContainer>.',
    )
  }
  return value
}

/** Context value published by `TiersUpgradeSection` for composable child views. */
export interface TiersUpgradeContextValue {
  /** Current plan display name, or `null` before loaded. */
  readonly plan: string | null
  /** Current plan key, or `null` before loaded. */
  readonly planKey: string | null
  /** Whether the user is currently on a free plan. */
  readonly isFree: boolean
  /** Whether the current paid subscription auto-renews. */
  readonly autoRenews: boolean
  /** Available billing tiers. */
  readonly tiers: readonly Tier[]
  /** Active checkout loading key while a request is in flight, or `null`. */
  readonly upgradeLoading: string | null
  /** Error message from the most recent checkout attempt, if any. */
  readonly upgradeError: string
  /** Error message from the most recent cancellation attempt, if any. */
  readonly cancelError: string
  /** Start checkout (or invoke `onSelectTier`) for the selected price. */
  startCheckout: (stripePriceId: string, tier?: Tier, price?: TierPrice) => Promise<void>
  /** Cancel or downgrade the current subscription. */
  cancelSubscription: () => Promise<void>
  /** Open the upgrade modal (used in `'summary'` and `'custom'` layouts). */
  openUpgradeModal: () => void
  /** Close the upgrade modal (used in `'summary'` and `'custom'` layouts). */
  closeUpgradeModal: () => void
}

/**
 * The Svelte context key for the tiers-upgrade context. `TiersUpgradeSection`
 * provides reactive getter-backed state and actions with
 * `setContext(TiersUpgradeContext, …)` during its initialization.
 */
export const TiersUpgradeContext: symbol = Symbol('molecule-settings-tiers-upgrade')

/**
 * Reads the enclosing `<TiersUpgradeSection>` state and actions from custom
 * child components (for example custom plan cards rendered inside
 * `<TiersUpgradeSection layout="custom">…</TiersUpgradeSection>`).
 *
 * @returns The section's live billing state and checkout/cancel actions.
 * @throws {Error} When rendered outside a `TiersUpgradeSection`.
 */
export function useTiersUpgrade(): TiersUpgradeContextValue {
  const value = getContext<TiersUpgradeContextValue | undefined>(TiersUpgradeContext)
  if (!value) {
    throw new Error('useTiersUpgrade must be used inside <TiersUpgradeSection>')
  }
  return value
}
