import {
  createContext,
  type JSX,
  type ReactNode,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react'

import { serverErrorMessage } from '@molecule/app-http'
import { useHttpClient, useTranslation } from '@molecule/app-react'
import { getClassMap } from '@molecule/app-ui'
import { Alert, Badge, Button, ConfirmButton, Flex, Modal } from '@molecule/app-ui-react'
import { Box, Text } from '@molecule/app-ui-react/elements'
import { openUrl } from '@molecule/app-utilities'

import { SettingsSection, type SettingsSectionCollapsibleProps } from './SettingsSection.js'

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

/** React context published by {@link TiersUpgradeSection}; consume via {@link useTiersUpgrade}. */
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
  children?: ReactNode
  /** Classes applied to the section. */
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
export function TiersUpgradeSection({
  redirectToCheckout = openUrl,
  layout = 'summary',
  tiers: controlledTiers,
  currentPlanKey,
  currentPlanName,
  isFree: controlledIsFree,
  autoRenews: controlledAutoRenews,
  headingId,
  dataMolId,
  onSelectTier,
  onCancel,
  cancelDoneLabel,
  successFeedbackMs = 2500,
  children,
  className,
  variant,
  collapsible,
  defaultOpen,
  open,
  onOpenChange,
  summary,
}: TiersUpgradeSectionProps = {}): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  const http = useHttpClient()

  const [fetchedPlan, setFetchedPlan] = useState<string | null>(null)
  const [fetchedPlanKey, setFetchedPlanKey] = useState<string | null>(null)
  const [fetchedIsFree, setFetchedIsFree] = useState(true)
  const [fetchedAutoRenews, setFetchedAutoRenews] = useState(true)
  const [fetchedTiers, setFetchedTiers] = useState<Tier[]>([])
  const [statusVersion, setStatusVersion] = useState(0)
  const [showUpgrade, setShowUpgrade] = useState(false)
  const [upgradeLoading, setUpgradeLoading] = useState<string | null>(null)
  const [upgradeError, setUpgradeError] = useState('')
  const [cancelError, setCancelError] = useState('')
  const [doneBanner, setDoneBanner] = useState<{ planKey: string; label: string } | null>(null)
  const doneTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    return () => {
      if (doneTimerRef.current !== null) clearTimeout(doneTimerRef.current)
    }
  }, [])

  const flashDone = (targetPlanKey: string, label: string | undefined): void => {
    if (!label) return
    if (doneTimerRef.current !== null) clearTimeout(doneTimerRef.current)
    setDoneBanner({ planKey: targetPlanKey, label })
    doneTimerRef.current = setTimeout(() => {
      setDoneBanner(null)
      doneTimerRef.current = null
    }, successFeedbackMs)
  }

  const needsStatusFetch =
    currentPlanKey === undefined && currentPlanName === undefined && controlledIsFree === undefined
  const needsTiersFetch = controlledTiers === undefined

  useEffect(() => {
    if (!needsStatusFetch && !needsTiersFetch) return
    let cancelled = false
    Promise.all([
      needsStatusFetch
        ? http
            .get<{
              planKey?: string
              name?: string
              isFree?: boolean
              autoRenews?: boolean
            }>('/api/billing/status')
            .catch((_error) => null)
        : Promise.resolve(null),
      needsTiersFetch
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
    return () => {
      cancelled = true
    }
  }, [http, statusVersion, needsStatusFetch, needsTiersFetch])

  const plan = currentPlanName !== undefined ? currentPlanName : fetchedPlan
  const planKey = currentPlanKey !== undefined ? currentPlanKey : fetchedPlanKey
  const isFree = controlledIsFree !== undefined ? controlledIsFree : fetchedIsFree
  const autoRenews = controlledAutoRenews !== undefined ? controlledAutoRenews : fetchedAutoRenews
  const tiers: readonly Tier[] = controlledTiers !== undefined ? controlledTiers : fetchedTiers

  const currentTier = planKey !== null ? tiers.find((tier) => tier.planKey === planKey) : undefined

  // Offers shown in the upgrade / change-plan modal:
  // - Any non-free tier the user is not currently on, AND
  // - The current paid tier when `autoRenews` is false (manual renewal).
  const modalOffers = tiers.flatMap((tier) => {
    const isCurrent = planKey !== null && tier.planKey === planKey
    const isFreeTier = tier.planKey === 'free' || (tier.prices.length === 0 && !tier.unavailable)
    if (isFreeTier) return []
    if (isCurrent && (isFree || autoRenews)) return []
    return tier.prices.map((price) => {
      const canCheckout =
        !tier.unavailable &&
        (Boolean(price.stripePriceId) || (tier.unavailable === false && Boolean(onSelectTier)))
      return {
        tier,
        price,
        priceId: price.stripePriceId || `${tier.planKey}-${price.interval}`,
        isCurrent,
        canCheckout,
      }
    })
  })
  const hasBuyableOffers = modalOffers.some((offer) => offer.canCheckout)
  const hasOtherBuyableOffers = modalOffers.some((offer) => !offer.isCurrent && offer.canCheckout)
  const hasUnavailablePaidTiers =
    !hasBuyableOffers &&
    tiers.some(
      (tier) =>
        tier.planKey !== 'free' &&
        (tier.planKey !== planKey || (!isFree && !autoRenews)) &&
        (Boolean(tier.unavailable) ||
          (tier.unavailable !== false &&
            tier.prices.length > 0 &&
            tier.prices.every((price) => !price.stripePriceId))),
    )

  const handleStartCheckout = async (
    stripePriceId: string,
    tier?: Tier,
    price?: TierPrice,
  ): Promise<void> => {
    setUpgradeError('')
    setUpgradeLoading(stripePriceId || tier?.planKey || 'pending')
    try {
      if (onSelectTier && tier && price) {
        const result = await onSelectTier(tier, price)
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
        redirectToCheckout(data.checkoutUrl)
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
      if (onCancel) {
        outcome = await onCancel()
      } else {
        await http.post('/api/billing/cancel', {})
      }
      if (outcome !== false && targetTier) {
        flashDone(targetTier.planKey, targetTier.doneLabel ?? cancelDoneLabel)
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
    plan,
    planKey,
    isFree,
    autoRenews,
    tiers,
    upgradeLoading,
    upgradeError,
    cancelError,
    startCheckout: handleStartCheckout,
    cancelSubscription: handleCancelSubscription,
    openUpgradeModal: () => setShowUpgrade(true),
    closeUpgradeModal: () => setShowUpgrade(false),
  }

  return (
    <TiersUpgradeContext.Provider value={contextValue}>
      <SettingsSection
        title={t('settings.billing', undefined, { defaultValue: 'Billing' })}
        headingId={headingId}
        className={className}
        dataMolId={dataMolId}
        variant={variant}
        collapsible={collapsible}
        defaultOpen={defaultOpen}
        open={open}
        onOpenChange={onOpenChange}
        summary={
          summary ??
          (plan ? `${t('settings.plan', undefined, { defaultValue: 'Plan: ' })}${plan}` : undefined)
        }
      >
        {layout === 'summary' && (
          <Box as="div" className={cm.stack(1)}>
            <Flex align="center" justify="between" gap="sm">
              {/* The plan line waits for the server: there is no plan name to guess. */}
              {plan ? (
                <Text as="span" className={cm.textSize('sm')}>
                  {t('settings.plan', undefined, { defaultValue: 'Plan: ' })}
                  <Text as="strong">{plan}</Text>
                </Text>
              ) : (
                <Text as="span" />
              )}
              {isFree ? (
                hasBuyableOffers ? (
                  <Button variant="outline" size="sm" onClick={() => setShowUpgrade(true)}>
                    {t('settings.upgrade', undefined, { defaultValue: 'Upgrade' })}
                  </Button>
                ) : hasUnavailablePaidTiers ? (
                  <Button variant="outline" size="sm" disabled data-mol-id="billing-unavailable">
                    {t('settings.billing.unavailable', undefined, { defaultValue: 'Unavailable' })}
                  </Button>
                ) : null
              ) : (
                <Flex align="center" gap="xs">
                  {hasBuyableOffers ? (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setShowUpgrade(true)}
                      data-mol-id="billing-change-plan"
                    >
                      {hasOtherBuyableOffers
                        ? t('settings.billing.changePlan', undefined, {
                            defaultValue: 'Change plan',
                          })
                        : t('settings.billing.renew', undefined, { defaultValue: 'Renew' })}
                    </Button>
                  ) : !autoRenews && hasUnavailablePaidTiers ? (
                    <Button variant="outline" size="sm" disabled data-mol-id="billing-unavailable">
                      {t('settings.billing.unavailable', undefined, {
                        defaultValue: 'Unavailable',
                      })}
                    </Button>
                  ) : null}
                  {autoRenews ? (
                    <ConfirmButton
                      variant="outline"
                      size="sm"
                      label={t('settings.billing.cancel', undefined, { defaultValue: 'Cancel' })}
                      confirmLabel={t('settings.billing.cancelConfirm', undefined, {
                        defaultValue: 'Cancel your subscription?',
                      })}
                      onConfirm={handleCancelSubscription}
                      data-mol-id="billing-cancel-subscription"
                    />
                  ) : null}
                </Flex>
              )}
            </Flex>
            {currentTier?.statusNote ? (
              <Text
                as="p"
                data-mol-id={`tier-status-${currentTier.planKey}`}
                className={cm.cn(cm.textSize('xs'), cm.textMuted)}
              >
                {currentTier.statusNote}
              </Text>
            ) : null}
          </Box>
        )}

        {layout === 'cards' && (
          <Box as="div" className={cm.stack(3)} data-mol-id="tier-cards">
            {tiers.map((tier) => {
              const isCurrent = planKey !== null && tier.planKey === planKey
              const primaryPrice = tier.prices[0]
              const isFreeTier =
                tier.planKey === 'free' || (tier.prices.length === 0 && !tier.unavailable)
              const hasCheckout = Boolean(
                !tier.unavailable &&
                primaryPrice &&
                (Boolean(primaryPrice.stripePriceId) ||
                  (tier.unavailable === false && Boolean(onSelectTier))),
              )
              const canRenew = isCurrent && !isFreeTier && !autoRenews && hasCheckout
              const canDowngrade = !isCurrent && isFreeTier && !isFree
              const canPurchase = !isCurrent && !isFreeTier && hasCheckout
              const showUnavailable =
                (!isCurrent && !isFreeTier && !canPurchase) ||
                (isCurrent && !isFreeTier && !autoRenews && !canRenew)
              const loadingKey = primaryPrice?.stripePriceId || tier.planKey
              const doneLabel = doneBanner?.planKey === tier.planKey ? doneBanner.label : null

              return (
                <Box
                  as="article"
                  key={tier.planKey}
                  aria-current={isCurrent ? 'true' : undefined}
                  data-mol-id={`tier-card-${tier.planKey}`}
                  data-current={isCurrent ? 'true' : undefined}
                  className={cm.cn(
                    cm.borderAll,
                    cm.cornerRadius('md'),
                    cm.sp('p', 3),
                    cm.stack(2),
                    isCurrent ? cm.borderColor('primary') : undefined,
                  )}
                >
                  <Flex align="center" justify="between" gap="sm">
                    <Flex align="center" gap="xs">
                      <Text as="h4" className={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'))}>
                        {tier.name}
                      </Text>
                      {isCurrent ? (
                        <Badge color="primary" size="sm" data-mol-id="tier-current">
                          {t('settings.billing.current', undefined, { defaultValue: 'Current' })}
                        </Badge>
                      ) : null}
                    </Flex>
                    {primaryPrice?.priceLabel ? (
                      <Text
                        as="span"
                        data-mol-id={`tier-price-${tier.planKey}`}
                        className={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'))}
                      >
                        {primaryPrice.priceLabel}
                      </Text>
                    ) : null}
                  </Flex>
                  {tier.description ? (
                    <Text as="p" className={cm.cn(cm.textSize('xs'), cm.textMuted)}>
                      {tier.description}
                    </Text>
                  ) : null}
                  {tier.features && tier.features.length > 0 ? (
                    <Box as="ul" className={cm.stack(1)}>
                      {tier.features.map((feature) => {
                        const label = typeof feature === 'string' ? feature : feature.label
                        const included =
                          typeof feature === 'string' ? true : feature.included !== false
                        return (
                          <Box as="li" key={label} data-included={included ? 'true' : 'false'}>
                            <Text
                              as="span"
                              aria-label={
                                included
                                  ? undefined
                                  : t(
                                      'settings.billing.featureNotIncluded',
                                      { feature: label },
                                      { defaultValue: 'Not included: {{feature}}' },
                                    )
                              }
                              className={cm.cn(
                                cm.textSize('xs'),
                                included ? cm.textMuted : cm.textSubtle,
                              )}
                            >
                              {included ? label : `− ${label}`}
                            </Text>
                          </Box>
                        )
                      })}
                    </Box>
                  ) : null}
                  {tier.statusNote ? (
                    <Text
                      as="p"
                      data-mol-id={`tier-status-${tier.planKey}`}
                      className={cm.cn(cm.textSize('xs'), cm.textMuted)}
                    >
                      {tier.statusNote}
                    </Text>
                  ) : null}
                  {doneLabel ? (
                    <Button
                      size="sm"
                      fullWidth
                      disabled
                      data-mol-id={`tier-action-${tier.planKey}`}
                    >
                      {doneLabel}
                    </Button>
                  ) : canDowngrade ? (
                    <Button
                      variant="outline"
                      size="sm"
                      fullWidth
                      onClick={() => void handleCancelSubscription(tier)}
                      data-mol-id={`tier-action-${tier.planKey}`}
                    >
                      {tier.actionLabels?.downgrade ??
                        tier.actionLabel ??
                        t('settings.billing.downgrade', undefined, { defaultValue: 'Downgrade' })}
                    </Button>
                  ) : canRenew && primaryPrice ? (
                    <Button
                      size="sm"
                      fullWidth
                      loading={upgradeLoading === loadingKey}
                      onClick={() =>
                        void handleStartCheckout(
                          primaryPrice.stripePriceId ?? '',
                          tier,
                          primaryPrice,
                        )
                      }
                      data-mol-id={`tier-action-${tier.planKey}`}
                    >
                      {tier.actionLabels?.renew ??
                        tier.actionLabel ??
                        t('settings.billing.renew', undefined, { defaultValue: 'Renew' })}
                    </Button>
                  ) : canPurchase && primaryPrice ? (
                    <Button
                      size="sm"
                      fullWidth
                      loading={upgradeLoading === loadingKey}
                      onClick={() =>
                        void handleStartCheckout(
                          primaryPrice.stripePriceId ?? '',
                          tier,
                          primaryPrice,
                        )
                      }
                      data-mol-id={`tier-action-${tier.planKey}`}
                    >
                      {tier.actionLabels?.subscribe ??
                        tier.actionLabel ??
                        t('settings.billing.subscribe', undefined, { defaultValue: 'Subscribe' })}
                    </Button>
                  ) : showUnavailable ? (
                    <Button
                      variant="outline"
                      size="sm"
                      fullWidth
                      disabled
                      data-mol-id={`tier-action-${tier.planKey}`}
                    >
                      {tier.actionLabels?.unavailable ??
                        t('settings.billing.unavailable', undefined, {
                          defaultValue: 'Unavailable',
                        })}
                    </Button>
                  ) : null}
                </Box>
              )
            })}
          </Box>
        )}

        {layout !== 'summary' && upgradeError ? (
          <Alert status="error" className={cm.sp('mt', 3)}>
            {upgradeError}
          </Alert>
        ) : null}
        {cancelError ? (
          <Alert status="error" className={cm.sp('mt', 3)}>
            {cancelError}
          </Alert>
        ) : null}
        {children ? (
          layout === 'custom' ? (
            children
          ) : (
            <Box as="div" className={cm.sp('mt', 3)}>
              {children}
            </Box>
          )
        ) : null}
      </SettingsSection>

      {(layout === 'summary' || layout === 'custom') && (
        <Modal
          open={showUpgrade}
          onClose={() => setShowUpgrade(false)}
          title={t('settings.billing.upgradeTitle', undefined, {
            defaultValue: 'Upgrade your plan',
          })}
        >
          {upgradeError ? (
            <Alert status="error" className={cm.sp('mb', 4)}>
              {upgradeError}
            </Alert>
          ) : null}
          <Box as="ul" className={cm.stack(3)}>
            {modalOffers.map(({ tier, price, priceId, isCurrent, canCheckout }) => (
              <Box
                as="li"
                key={`${tier.planKey}-${priceId}`}
                className={cm.cn(cm.sp('p', 4), cm.stack(2))}
                data-mol-id={`tier-modal-option-${tier.planKey}`}
              >
                <Flex align="center" justify="between" gap="sm">
                  <Box as="div">
                    <Flex align="center" gap="xs">
                      <Text as="p" className={cm.fontWeight('semibold')}>
                        {tier.name} ({price.interval})
                      </Text>
                      {isCurrent ? (
                        <Badge color="primary" size="sm" data-mol-id="tier-current">
                          {t('settings.billing.current', undefined, { defaultValue: 'Current' })}
                        </Badge>
                      ) : null}
                    </Flex>
                    <Text
                      as="p"
                      data-mol-id={`tier-price-${tier.planKey}`}
                      className={cm.cn(cm.textSize('xs'), cm.textMuted)}
                    >
                      {price.priceLabel}
                    </Text>
                  </Box>
                  {canCheckout ? (
                    <Button
                      size="sm"
                      loading={upgradeLoading === priceId}
                      onClick={() =>
                        void handleStartCheckout(price.stripePriceId ?? '', tier, price)
                      }
                      data-mol-id={`tier-modal-action-${tier.planKey}`}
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
                  ) : (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled
                      data-mol-id={`tier-modal-action-${tier.planKey}`}
                    >
                      {tier.actionLabels?.unavailable ??
                        t('settings.billing.unavailable', undefined, {
                          defaultValue: 'Unavailable',
                        })}
                    </Button>
                  )}
                </Flex>
                {tier.description ? (
                  <Text as="p" className={cm.cn(cm.textSize('xs'), cm.textMuted)}>
                    {tier.description}
                  </Text>
                ) : null}
                {tier.features && tier.features.length > 0 ? (
                  <Box as="ul" className={cm.stack(1)}>
                    {tier.features.map((feature) => {
                      const label = typeof feature === 'string' ? feature : feature.label
                      const included =
                        typeof feature === 'string' ? true : feature.included !== false
                      return (
                        <Box as="li" key={label} data-included={included ? 'true' : 'false'}>
                          <Text
                            as="span"
                            aria-label={
                              included
                                ? undefined
                                : t(
                                    'settings.billing.featureNotIncluded',
                                    { feature: label },
                                    { defaultValue: 'Not included: {{feature}}' },
                                  )
                            }
                            className={cm.cn(
                              cm.textSize('xs'),
                              included ? cm.textMuted : cm.textSubtle,
                            )}
                          >
                            {included ? label : `− ${label}`}
                          </Text>
                        </Box>
                      )
                    })}
                  </Box>
                ) : null}
                {tier.statusNote ? (
                  <Text
                    as="p"
                    data-mol-id={`tier-status-${tier.planKey}`}
                    className={cm.cn(cm.textSize('xs'), cm.textMuted)}
                  >
                    {tier.statusNote}
                  </Text>
                ) : null}
              </Box>
            ))}
          </Box>
        </Modal>
      )}
    </TiersUpgradeContext.Provider>
  )
}
