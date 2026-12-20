/**
 * The multi-tier billing section.
 *
 * @module
 */

import {
  createContext,
  createEffect,
  createMemo,
  createSignal,
  For,
  type JSX,
  Match,
  onCleanup,
  Show,
  Switch,
  useContext,
} from 'solid-js'

import { serverErrorMessage } from '@molecule/app-http'
import { PresentWhileNode, useHttpClient, useTranslation } from '@molecule/app-solid'
import { getClassMap, molIdProps } from '@molecule/app-ui'
import { Alert, Badge, Button, ConfirmButton, Flex, Modal } from '@molecule/app-ui-solid'
import { openUrl } from '@molecule/app-utilities'

import { SettingsSection } from './SettingsSection.jsx'
import type { SettingsSectionCollapsibleProps } from './types.js'

/** One price of a billing tier, mapped from `/api/billing/tiers`. */
export interface TierPrice {
  stripePriceId?: string | null
  interval: string
  priceLabel: string
}

/** One feature entry on a {@link Tier} card (plain string or included/excluded descriptor). */
export interface TierFeature {
  label: string
  /** Defaults to `true`. Set `false` for features not included in this tier. */
  included?: boolean
}

/** Per-state custom action button labels for a {@link Tier}. */
export interface TierActionLabels {
  /** Label when subscribing or switching to this tier. */
  subscribe?: string
  /** Label when renewing the current non-auto-renewing tier. */
  renew?: string
  /** Label when downgrading to this free tier. */
  downgrade?: string
  /** Label when this tier cannot be checked out (disabled button). */
  unavailable?: string
}

/** One billing tier, mapped from `/api/billing/tiers` or passed directly via `tiers`. */
export interface Tier {
  planKey: string
  name: string
  prices: TierPrice[]
  /** Optional short tier description shown in `'cards'` layout and the upgrade modal. */
  description?: string
  /** Optional feature bullet list shown in `'cards'` layout and the upgrade modal (strings or `{ label, included? }` entries). */
  features?: readonly (string | TierFeature)[]
  /** Optional status line (for example renewal or expiration date) shown on the card, summary row, and modal. */
  statusNote?: string
  /** Optional custom action button label for actionable states (`subscribe`, `renew`, `downgrade`). Never overrides the disabled `Unavailable` label. */
  actionLabel?: string
  /** Optional per-state custom action button labels; takes precedence over `actionLabel`. */
  actionLabels?: TierActionLabels
  /** Optional transient button label shown briefly after this tier's action succeeds (for example `'Purchased!'`). */
  doneLabel?: string
  /** Mark a non-free tier as unavailable (`true`) or explicitly allow `onSelectTier` without a `stripePriceId` (`false`). */
  unavailable?: boolean
}

/** Layout modes supported by {@link TiersUpgradeSection}. */
export type TiersUpgradeLayout = 'summary' | 'cards' | 'custom'

/** Context value published by {@link TiersUpgradeSection} for composable child views. */
export interface TiersUpgradeContextValue {
  plan: string | null
  planKey: string | null
  isFree: boolean
  autoRenews: boolean
  tiers: readonly Tier[]
  upgradeLoading: string | null
  upgradeError: string
  cancelError: string
  startCheckout: (stripePriceId: string, tier?: Tier, price?: TierPrice) => Promise<void>
  cancelSubscription: () => Promise<void>
  openUpgradeModal: () => void
  closeUpgradeModal: () => void
}

/** Solid context published by {@link TiersUpgradeSection}; consume via {@link useTiersUpgrade}. */
export const TiersUpgradeContext = createContext<TiersUpgradeContextValue | null>(null)

/**
 * Read the enclosing `<TiersUpgradeSection>` state and actions from custom
 * child components (for example custom plan cards rendered inside
 * `<TiersUpgradeSection layout="custom">…</TiersUpgradeSection>`).
 *
 * @returns The section's live billing state and checkout/cancel actions.
 */
export function useTiersUpgrade(): TiersUpgradeContextValue {
  const ctx = useContext(TiersUpgradeContext)
  if (!ctx) {
    throw new Error('useTiersUpgrade must be used inside <TiersUpgradeSection>')
  }
  return ctx
}

/** Props for {@link TiersUpgradeSection}. */
export interface TiersUpgradeSectionProps extends SettingsSectionCollapsibleProps {
  /** Additional content (or full custom tier UI when `layout="custom"`). */
  children?: JSX.Element
  /** Additional classes on the section root. */
  className?: string
  /** Optional `id` on the section heading, linked to `<section aria-labelledby>`. */
  headingId?: string
  /** Optional `data-mol-id` attribute applied to the root section element. */
  dataMolId?: string
  /**
   * Presentation layout:
   * - `'summary'` (default): single current-plan row + Upgrade modal / Cancel button.
   * - `'cards'`: inline plan cards with current-plan badge, features, and per-card action buttons.
   * - `'custom'`: renders only the section heading, error alerts, and `children` (which can read `useTiersUpgrade()`).
   */
  layout?: TiersUpgradeLayout
  /** Optional caller-supplied tier list (skips fetching `/api/billing/tiers`). */
  tiers?: readonly Tier[]
  /** Optional caller-supplied current plan key (skips relying on `/api/billing/status`). */
  currentPlanKey?: string | null
  /** Optional caller-supplied current plan display name. */
  currentPlanName?: string | null
  /** Optional override indicating whether the current plan is free. */
  isFree?: boolean
  /** Optional override indicating whether the current paid plan auto-renews (when `false`, `'cards'` layout offers Renew). */
  autoRenews?: boolean
  /**
   * Custom handler invoked when selecting a tier/price (replaces `POST /api/billing/checkout`).
   * Return `false` (for example after opening an external checkout page) to skip transient `doneLabel` feedback.
   */
  onSelectTier?: (tier: Tier, price: TierPrice) => void | boolean | Promise<void | boolean>
  /** Custom handler invoked when cancelling/downgrading (replaces `POST /api/billing/cancel`). */
  onCancel?: () => void | boolean | Promise<void | boolean>
  /** Optional transient button label shown briefly after downgrading/cancelling when the tier omits `doneLabel`. */
  cancelDoneLabel?: string
  /** Duration in milliseconds to display `doneLabel` / `cancelDoneLabel` after a successful action. Defaults to `2500`. */
  successFeedbackMs?: number
  /**
   * How the page leaves for the checkout URL the server returns. Defaults to a
   * full-page navigation (`openUrl` from `@molecule/app-utilities`).
   */
  redirectToCheckout?: (checkoutUrl: string) => void
}

/**
 * Billing section with full multi-tier upgrade flow.
 *
 * Replaces the simpler `<BillingSection>` for apps backed by
 * `@molecule/api-payments-stripe` + `@molecule/api-resource-payment`
 * — loads the user's current plan from `/api/billing/status`,
 * loads available tiers from `/api/billing/tiers`, and renders either:
 * - `'summary'` (default): a current-plan row plus an Upgrade modal / Cancel button.
 * - `'cards'`: inline plan cards with features, current-plan badge, and
 *   Purchase / Renew / Downgrade actions.
 * - `'custom'`: custom JSX `children` reading state and actions from
 *   {@link useTiersUpgrade}.
 *
 * @param props - Component props.
 * @returns The billing section.
 */
export function TiersUpgradeSection(props: TiersUpgradeSectionProps = {}): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  const http = useHttpClient()

  const layout = (): TiersUpgradeLayout => props.layout ?? 'summary'

  const [fetchedPlan, setFetchedPlan] = createSignal<string | null>(null)
  const [fetchedPlanKey, setFetchedPlanKey] = createSignal<string | null>(null)
  const [fetchedIsFree, setFetchedIsFree] = createSignal(true)
  const [fetchedAutoRenews, setFetchedAutoRenews] = createSignal(true)
  const [fetchedTiers, setFetchedTiers] = createSignal<Tier[]>([])
  const [statusVersion, setStatusVersion] = createSignal(0)
  const [showUpgrade, setShowUpgrade] = createSignal(false)
  const [upgradeLoading, setUpgradeLoading] = createSignal<string | null>(null)
  const [upgradeError, setUpgradeError] = createSignal('')
  const [cancelError, setCancelError] = createSignal('')
  const [doneBanner, setDoneBanner] = createSignal<{ planKey: string; label: string } | null>(null)
  let doneTimer: ReturnType<typeof setTimeout> | null = null

  onCleanup(() => {
    if (doneTimer !== null) clearTimeout(doneTimer)
  })

  const flashDone = (targetPlanKey: string, label: string | undefined): void => {
    if (!label) return
    if (doneTimer !== null) clearTimeout(doneTimer)
    setDoneBanner({ planKey: targetPlanKey, label })
    doneTimer = setTimeout(() => {
      setDoneBanner(null)
      doneTimer = null
    }, props.successFeedbackMs ?? 2500)
  }

  const needsStatusFetch = (): boolean =>
    props.currentPlanKey === undefined &&
    props.currentPlanName === undefined &&
    props.isFree === undefined
  const needsTiersFetch = (): boolean => props.tiers === undefined

  createEffect(() => {
    const fetchStatus = needsStatusFetch()
    const fetchTiers = needsTiersFetch()
    statusVersion()
    if (!fetchStatus && !fetchTiers) return
    let cancelled = false
    onCleanup(() => {
      cancelled = true
    })
    void Promise.all([
      fetchStatus
        ? http
            .get<{
              planKey?: string
              name?: string
              isFree?: boolean
              autoRenews?: boolean
            }>('/api/billing/status')
            .catch((_error) => null)
        : Promise.resolve(null),
      fetchTiers
        ? http
            .get<{
              data?: Array<{
                key: string
                name: string
                description?: string
                features?: ReadonlyArray<string | TierFeature>
                prices: Array<{ stripePriceId: string | null; period: string; price: string }>
              }>
            }>('/api/billing/tiers')
            .catch((_error) => null)
        : Promise.resolve(null),
    ])
      .then(([statusRes, tiersRes]) => {
        if (cancelled) return
        const status = statusRes?.data ?? null
        if (status?.name) setFetchedPlan(status.name)
        if (status?.planKey) setFetchedPlanKey(status.planKey)
        if (typeof status?.isFree === 'boolean') setFetchedIsFree(status.isFree)
        if (typeof status?.autoRenews === 'boolean') setFetchedAutoRenews(status.autoRenews)
        const list = tiersRes?.data?.data
        if (Array.isArray(list)) {
          setFetchedTiers(
            list.map((tier) => ({
              planKey: tier.key,
              name: tier.name,
              ...(tier.description ? { description: tier.description } : {}),
              ...(Array.isArray(tier.features) ? { features: tier.features } : {}),
              prices: (tier.prices || []).map((p) => ({
                stripePriceId: p.stripePriceId ?? undefined,
                interval: p.period,
                priceLabel: p.price,
              })),
            })),
          )
        }
      })
      .catch((_error) => {
        // Fetch failures already resolve to null above; this only guards the
        // mapping, keeping the section on its defaults rather than throwing.
      })
  })

  const plan = (): string | null =>
    props.currentPlanName !== undefined ? props.currentPlanName : fetchedPlan()
  const planKey = (): string | null =>
    props.currentPlanKey !== undefined ? props.currentPlanKey : fetchedPlanKey()
  const isFree = (): boolean => (props.isFree !== undefined ? props.isFree : fetchedIsFree())
  const autoRenews = (): boolean =>
    props.autoRenews !== undefined ? props.autoRenews : fetchedAutoRenews()
  const tiers = (): readonly Tier[] => (props.tiers !== undefined ? props.tiers : fetchedTiers())

  const currentTier = (): Tier | undefined => {
    const currentKey = planKey()
    return currentKey !== null ? tiers().find((tier) => tier.planKey === currentKey) : undefined
  }

  // Offers shown in the upgrade / change-plan modal:
  // - Any non-free tier the user is not currently on, AND
  // - The current paid tier when `autoRenews` is false (manual renewal).
  const modalOffers = createMemo<
    Array<{
      tier: Tier
      price: TierPrice
      priceId: string
      isCurrent: boolean
      canCheckout: boolean
    }>
  >(() => {
    const currentKey = planKey()
    const free = isFree()
    const renews = autoRenews()
    const hasSelectHandler = Boolean(props.onSelectTier)
    return tiers().flatMap((tier) => {
      const isCurrent = currentKey !== null && tier.planKey === currentKey
      const isFreeTier = tier.planKey === 'free' || (tier.prices.length === 0 && !tier.unavailable)
      if (isFreeTier) return []
      if (isCurrent && (free || renews)) return []
      return tier.prices.map((price) => {
        const canCheckout =
          !tier.unavailable &&
          (Boolean(price.stripePriceId) || (tier.unavailable === false && hasSelectHandler))
        return {
          tier,
          price,
          priceId: price.stripePriceId || `${tier.planKey}-${price.interval}`,
          isCurrent,
          canCheckout,
        }
      })
    })
  })
  const hasBuyableOffers = (): boolean => modalOffers().some((offer) => offer.canCheckout)
  const hasOtherBuyableOffers = (): boolean =>
    modalOffers().some((offer) => !offer.isCurrent && offer.canCheckout)
  const hasUnavailablePaidTiers = (): boolean => {
    if (hasBuyableOffers()) return false
    const currentKey = planKey()
    const free = isFree()
    const renews = autoRenews()
    return tiers().some(
      (tier) =>
        tier.planKey !== 'free' &&
        (tier.planKey !== currentKey || (!free && !renews)) &&
        (Boolean(tier.unavailable) ||
          (tier.unavailable !== false &&
            tier.prices.length > 0 &&
            tier.prices.every((price) => !price.stripePriceId))),
    )
  }

  const handleStartCheckout = async (
    stripePriceId: string,
    tier?: Tier,
    price?: TierPrice,
  ): Promise<void> => {
    setUpgradeError('')
    setUpgradeLoading(stripePriceId || tier?.planKey || 'pending')
    try {
      if (props.onSelectTier && tier && price) {
        const result = await props.onSelectTier(tier, price)
        setShowUpgrade(false)
        if (result !== false) flashDone(tier.planKey, tier.doneLabel)
        setStatusVersion((version) => version + 1)
        return
      }
      const res = await http.post<{ checkoutUrl?: string; updated?: boolean }>(
        '/api/billing/checkout',
        { priceId: stripePriceId },
      )
      const data = res.data
      if (data?.checkoutUrl) {
        const leave = props.redirectToCheckout ?? openUrl
        leave(data.checkoutUrl)
        return
      }
      if (data?.updated) {
        setShowUpgrade(false)
        if (tier) flashDone(tier.planKey, tier.doneLabel)
        setStatusVersion((version) => version + 1)
        return
      }
      setUpgradeError(
        t('settings.billing.checkoutFailed', undefined, {
          defaultValue: 'Could not start checkout.',
        }),
      )
    } catch (err) {
      setUpgradeError(
        serverErrorMessage(err) ??
          t('settings.billing.checkoutFailed', undefined, {
            defaultValue: 'Could not start checkout.',
          }),
      )
    } finally {
      setUpgradeLoading(null)
    }
  }

  const handleCancelSubscription = async (targetTier?: Tier): Promise<void> => {
    setCancelError('')
    try {
      let outcome: void | boolean = undefined
      if (props.onCancel) {
        outcome = await props.onCancel()
      } else {
        await http.post('/api/billing/cancel', {})
      }
      if (outcome !== false && targetTier) {
        flashDone(targetTier.planKey, targetTier.doneLabel ?? props.cancelDoneLabel)
      }
      // The server decides what the plan is now (a provider may cancel at period end).
      setStatusVersion((version) => version + 1)
    } catch (err) {
      setCancelError(
        serverErrorMessage(err) ??
          t('settings.billing.cancelFailed', undefined, {
            defaultValue: 'Could not cancel.',
          }),
      )
    }
  }

  const contextValue: TiersUpgradeContextValue = {
    get plan() {
      return plan()
    },
    get planKey() {
      return planKey()
    },
    get isFree() {
      return isFree()
    },
    get autoRenews() {
      return autoRenews()
    },
    get tiers() {
      return tiers()
    },
    get upgradeLoading() {
      return upgradeLoading()
    },
    get upgradeError() {
      return upgradeError()
    },
    get cancelError() {
      return cancelError()
    },
    startCheckout: handleStartCheckout,
    cancelSubscription: () => handleCancelSubscription(),
    openUpgradeModal: () => setShowUpgrade(true),
    closeUpgradeModal: () => setShowUpgrade(false),
  }

  return (
    <TiersUpgradeContext.Provider value={contextValue}>
      <SettingsSection
        title={t('settings.billing', undefined, { defaultValue: 'Billing' })}
        headingId={props.headingId}
        className={props.className}
        dataMolId={props.dataMolId}
        variant={props.variant}
        collapsible={props.collapsible}
        defaultOpen={props.defaultOpen}
        open={props.open}
        onOpenChange={props.onOpenChange}
        summary={
          props.summary ??
          (plan()
            ? `${t('settings.plan', undefined, { defaultValue: 'Plan: ' })}${plan()}`
            : undefined)
        }
      >
        <Show when={layout() === 'summary'}>
          <div class={cm.stack(1)}>
            <Flex align="center" justify="between" gap="sm">
              {/* The plan line waits for the server: there is no plan name to guess. */}
              <Show when={plan()} fallback={<span />}>
                {(name) => (
                  <span class={cm.textSize('sm')}>
                    {t('settings.plan', undefined, { defaultValue: 'Plan: ' })}
                    <strong>{name()}</strong>
                  </span>
                )}
              </Show>
              <Show
                when={isFree()}
                fallback={
                  <Flex align="center" gap="xs">
                    <Switch>
                      <Match when={hasBuyableOffers()}>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => setShowUpgrade(true)}
                          {...molIdProps('billing-change-plan')}
                        >
                          {hasOtherBuyableOffers()
                            ? t('settings.billing.changePlan', undefined, {
                                defaultValue: 'Change plan',
                              })
                            : t('settings.billing.renew', undefined, { defaultValue: 'Renew' })}
                        </Button>
                      </Match>
                      <Match when={!autoRenews() && hasUnavailablePaidTiers()}>
                        <Button
                          variant="outline"
                          size="sm"
                          disabled
                          {...molIdProps('billing-unavailable')}
                        >
                          {t('settings.billing.unavailable', undefined, {
                            defaultValue: 'Unavailable',
                          })}
                        </Button>
                      </Match>
                    </Switch>
                    <Show when={autoRenews()}>
                      <ConfirmButton
                        variant="outline"
                        size="sm"
                        label={t('settings.billing.cancel', undefined, { defaultValue: 'Cancel' })}
                        confirmLabel={t('settings.billing.cancelConfirm', undefined, {
                          defaultValue: 'Cancel your subscription?',
                        })}
                        onConfirm={() => handleCancelSubscription()}
                        {...molIdProps('billing-cancel-subscription')}
                      />
                    </Show>
                  </Flex>
                }
              >
                <Switch>
                  <Match when={hasBuyableOffers()}>
                    <Button variant="outline" size="sm" onClick={() => setShowUpgrade(true)}>
                      {t('settings.upgrade', undefined, { defaultValue: 'Upgrade' })}
                    </Button>
                  </Match>
                  <Match when={hasUnavailablePaidTiers()}>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled
                      {...molIdProps('billing-unavailable')}
                    >
                      {t('settings.billing.unavailable', undefined, {
                        defaultValue: 'Unavailable',
                      })}
                    </Button>
                  </Match>
                </Switch>
              </Show>
            </Flex>
            <Show when={currentTier()?.statusNote ? currentTier() : undefined}>
              {(tier) => (
                <p
                  data-mol-id={`tier-status-${tier().planKey}`}
                  class={cm.cn(cm.textSize('xs'), cm.textMuted)}
                >
                  {tier().statusNote}
                </p>
              )}
            </Show>
          </div>
        </Show>

        <Show when={layout() === 'cards'}>
          <div class={cm.stack(3)} {...molIdProps('tier-cards')}>
            <For each={tiers()}>
              {(tier) => {
                const isCurrent = (): boolean => planKey() !== null && tier.planKey === planKey()
                const primaryPrice = (): TierPrice | undefined => tier.prices[0]
                const isFreeTier = (): boolean =>
                  tier.planKey === 'free' || (tier.prices.length === 0 && !tier.unavailable)
                const hasCheckout = (): boolean => {
                  const price = primaryPrice()
                  return Boolean(
                    !tier.unavailable &&
                    price &&
                    (Boolean(price.stripePriceId) ||
                      (tier.unavailable === false && Boolean(props.onSelectTier))),
                  )
                }
                const canRenew = (): boolean =>
                  isCurrent() && !isFreeTier() && !autoRenews() && hasCheckout()
                const canDowngrade = (): boolean => !isCurrent() && isFreeTier() && !isFree()
                const canPurchase = (): boolean => !isCurrent() && !isFreeTier() && hasCheckout()
                const showUnavailable = (): boolean =>
                  (!isCurrent() && !isFreeTier() && !canPurchase()) ||
                  (isCurrent() && !isFreeTier() && !autoRenews() && !canRenew())
                const loadingKey = (): string => primaryPrice()?.stripePriceId || tier.planKey
                const doneLabel = (): string | null => {
                  const banner = doneBanner()
                  return banner?.planKey === tier.planKey ? banner.label : null
                }

                return (
                  <article
                    aria-current={isCurrent() ? 'true' : undefined}
                    {...molIdProps(`tier-card-${tier.planKey}`)}
                    data-current={isCurrent() ? 'true' : undefined}
                    class={cm.cn(
                      cm.borderAll,
                      cm.cornerRadius('md'),
                      cm.sp('p', 3),
                      cm.stack(2),
                      isCurrent() ? cm.borderColor('primary') : undefined,
                    )}
                  >
                    <Flex align="center" justify="between" gap="sm">
                      <Flex align="center" gap="xs">
                        <h4 class={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'))}>
                          {tier.name}
                        </h4>
                        <Show when={isCurrent()}>
                          <Badge color="primary" size="sm" {...molIdProps('tier-current')}>
                            {t('settings.billing.current', undefined, { defaultValue: 'Current' })}
                          </Badge>
                        </Show>
                      </Flex>
                      <Show when={primaryPrice()?.priceLabel}>
                        <span
                          data-mol-id={`tier-price-${tier.planKey}`}
                          class={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'))}
                        >
                          {primaryPrice()?.priceLabel}
                        </span>
                      </Show>
                    </Flex>
                    <Show when={tier.description}>
                      <p class={cm.cn(cm.textSize('xs'), cm.textMuted)}>{tier.description}</p>
                    </Show>
                    <Show when={tier.features && tier.features.length > 0}>
                      <ul class={cm.stack(1)}>
                        <For each={tier.features}>
                          {(feature) => {
                            const label = typeof feature === 'string' ? feature : feature.label
                            const included =
                              typeof feature === 'string' ? true : feature.included !== false
                            return (
                              <li data-included={included ? 'true' : 'false'}>
                                <span
                                  aria-label={
                                    included
                                      ? undefined
                                      : t(
                                          'settings.billing.featureNotIncluded',
                                          { feature: label },
                                          { defaultValue: 'Not included: {{feature}}' },
                                        )
                                  }
                                  class={cm.cn(
                                    cm.textSize('xs'),
                                    included ? cm.textMuted : cm.textSubtle,
                                  )}
                                >
                                  {included ? label : `\u2212 ${label}`}
                                </span>
                              </li>
                            )
                          }}
                        </For>
                      </ul>
                    </Show>
                    <Show when={tier.statusNote}>
                      <p
                        data-mol-id={`tier-status-${tier.planKey}`}
                        class={cm.cn(cm.textSize('xs'), cm.textMuted)}
                      >
                        {tier.statusNote}
                      </p>
                    </Show>
                    <Switch>
                      <Match when={doneLabel()}>
                        {(label) => (
                          <Button
                            size="sm"
                            fullWidth
                            disabled
                            {...molIdProps(`tier-action-${tier.planKey}`)}
                          >
                            {label()}
                          </Button>
                        )}
                      </Match>
                      <Match when={canDowngrade()}>
                        <Button
                          variant="outline"
                          size="sm"
                          fullWidth
                          onClick={() => void handleCancelSubscription(tier)}
                          {...molIdProps(`tier-action-${tier.planKey}`)}
                        >
                          {tier.actionLabels?.downgrade ??
                            tier.actionLabel ??
                            t('settings.billing.downgrade', undefined, {
                              defaultValue: 'Downgrade',
                            })}
                        </Button>
                      </Match>
                      <Match when={canRenew() && primaryPrice()}>
                        <Button
                          size="sm"
                          fullWidth
                          loading={upgradeLoading() === loadingKey()}
                          onClick={() => {
                            const p = primaryPrice()
                            if (p) void handleStartCheckout(p.stripePriceId ?? '', tier, p)
                          }}
                          {...molIdProps(`tier-action-${tier.planKey}`)}
                        >
                          {tier.actionLabels?.renew ??
                            tier.actionLabel ??
                            t('settings.billing.renew', undefined, { defaultValue: 'Renew' })}
                        </Button>
                      </Match>
                      <Match when={canPurchase() && primaryPrice()}>
                        <Button
                          size="sm"
                          fullWidth
                          loading={upgradeLoading() === loadingKey()}
                          onClick={() => {
                            const p = primaryPrice()
                            if (p) void handleStartCheckout(p.stripePriceId ?? '', tier, p)
                          }}
                          {...molIdProps(`tier-action-${tier.planKey}`)}
                        >
                          {tier.actionLabels?.subscribe ??
                            tier.actionLabel ??
                            t('settings.billing.subscribe', undefined, {
                              defaultValue: 'Subscribe',
                            })}
                        </Button>
                      </Match>
                      <Match when={showUnavailable()}>
                        <Button
                          variant="outline"
                          size="sm"
                          fullWidth
                          disabled
                          {...molIdProps(`tier-action-${tier.planKey}`)}
                        >
                          {tier.actionLabels?.unavailable ??
                            t('settings.billing.unavailable', undefined, {
                              defaultValue: 'Unavailable',
                            })}
                        </Button>
                      </Match>
                    </Switch>
                  </article>
                )
              }}
            </For>
          </div>
        </Show>

        <Show when={layout() !== 'summary' && upgradeError()}>
          <Alert status="error" className={cm.sp('mt', 3)}>
            {upgradeError()}
          </Alert>
        </Show>
        <Show when={cancelError()}>
          <Alert status="error" className={cm.sp('mt', 3)}>
            {cancelError()}
          </Alert>
        </Show>
        <PresentWhileNode node={props.children}>
          {(content) => (
            <Show
              when={layout() === 'custom'}
              fallback={<div class={cm.sp('mt', 3)}>{content()}</div>}
            >
              {content()}
            </Show>
          )}
        </PresentWhileNode>
      </SettingsSection>

      <Show when={layout() === 'summary' || layout() === 'custom'}>
        <Modal
          open={showUpgrade()}
          onClose={() => setShowUpgrade(false)}
          title={t('settings.billing.upgradeTitle', undefined, {
            defaultValue: 'Upgrade your plan',
          })}
        >
          <Show when={upgradeError()}>
            <Alert status="error" className={cm.sp('mb', 4)}>
              {upgradeError()}
            </Alert>
          </Show>
          <ul class={cm.stack(3)}>
            <For each={modalOffers()}>
              {({ tier, price, priceId, isCurrent, canCheckout }) => (
                <li
                  class={cm.cn(cm.sp('p', 4), cm.stack(2))}
                  data-mol-id={`tier-modal-option-${tier.planKey}`}
                >
                  <Flex align="center" justify="between" gap="sm">
                    <div>
                      <Flex align="center" gap="xs">
                        <p class={cm.fontWeight('semibold')}>
                          {tier.name} ({price.interval})
                        </p>
                        <Show when={isCurrent}>
                          <Badge color="primary" size="sm" {...molIdProps('tier-current')}>
                            {t('settings.billing.current', undefined, { defaultValue: 'Current' })}
                          </Badge>
                        </Show>
                      </Flex>
                      <p
                        data-mol-id={`tier-price-${tier.planKey}`}
                        class={cm.cn(cm.textSize('xs'), cm.textMuted)}
                      >
                        {price.priceLabel}
                      </p>
                    </div>
                    <Show
                      when={canCheckout}
                      fallback={
                        <Button
                          variant="outline"
                          size="sm"
                          disabled
                          {...molIdProps(`tier-modal-action-${tier.planKey}`)}
                        >
                          {tier.actionLabels?.unavailable ??
                            t('settings.billing.unavailable', undefined, {
                              defaultValue: 'Unavailable',
                            })}
                        </Button>
                      }
                    >
                      <Button
                        size="sm"
                        loading={upgradeLoading() === priceId}
                        onClick={() =>
                          void handleStartCheckout(price.stripePriceId ?? '', tier, price)
                        }
                        {...molIdProps(`tier-modal-action-${tier.planKey}`)}
                      >
                        {isCurrent
                          ? (tier.actionLabels?.renew ??
                            tier.actionLabel ??
                            t('settings.billing.renew', undefined, { defaultValue: 'Renew' }))
                          : (tier.actionLabels?.subscribe ??
                            tier.actionLabel ??
                            t('settings.billing.subscribe', undefined, {
                              defaultValue: 'Subscribe',
                            }))}
                      </Button>
                    </Show>
                  </Flex>
                  <Show when={tier.description}>
                    <p class={cm.cn(cm.textSize('xs'), cm.textMuted)}>{tier.description}</p>
                  </Show>
                  <Show when={tier.features && tier.features.length > 0}>
                    <ul class={cm.stack(1)}>
                      <For each={tier.features}>
                        {(feature) => {
                          const label = typeof feature === 'string' ? feature : feature.label
                          const included =
                            typeof feature === 'string' ? true : feature.included !== false
                          return (
                            <li data-included={included ? 'true' : 'false'}>
                              <span
                                aria-label={
                                  included
                                    ? undefined
                                    : t(
                                        'settings.billing.featureNotIncluded',
                                        { feature: label },
                                        { defaultValue: 'Not included: {{feature}}' },
                                      )
                                }
                                class={cm.cn(
                                  cm.textSize('xs'),
                                  included ? cm.textMuted : cm.textSubtle,
                                )}
                              >
                                {included ? label : `\u2212 ${label}`}
                              </span>
                            </li>
                          )
                        }}
                      </For>
                    </ul>
                  </Show>
                  <Show when={tier.statusNote}>
                    <p
                      data-mol-id={`tier-status-${tier.planKey}`}
                      class={cm.cn(cm.textSize('xs'), cm.textMuted)}
                    >
                      {tier.statusNote}
                    </p>
                  </Show>
                </li>
              )}
            </For>
          </ul>
        </Modal>
      </Show>
    </TiersUpgradeContext.Provider>
  )
}
