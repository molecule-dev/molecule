/**
 * Vue billing section with the full multi-tier upgrade flow.
 *
 * Vue counterpart of `@molecule/app-settings-panel-react`'s
 * `TiersUpgradeSection` — the same DOM, callbacks and service calls.
 *
 * @module
 */

import {
  computed,
  defineComponent,
  h,
  inject,
  type InjectionKey,
  onMounted,
  onUnmounted,
  type PropType,
  provide,
  type Ref,
  ref,
  type VNodeChild,
  watch,
} from 'vue'

import { serverErrorMessage } from '@molecule/app-http'
import { getClassMap } from '@molecule/app-ui'
import { Alert, Badge, Button, ConfirmButton, Flex, Modal } from '@molecule/app-ui-vue'
import { openUrl } from '@molecule/app-utilities'
import { toChildArray, useHttpClient, useTranslation } from '@molecule/app-vue'

import { SettingsSection } from './SettingsSection.js'
import type { TiersUpgradeSectionProps } from './types.js'

/** One price line of a tier, as the section renders it. */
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

/** Vue injection key published by {@link TiersUpgradeSection}; consume via {@link useTiersUpgrade}. */
export const TiersUpgradeContext: InjectionKey<TiersUpgradeContextValue> =
  Symbol('molecule-tiers-upgrade')

/**
 * Read the enclosing `<TiersUpgradeSection>` state and actions from custom
 * child components (for example custom plan cards rendered inside
 * `<TiersUpgradeSection layout="custom">…</TiersUpgradeSection>`).
 *
 * @returns The section's live billing state and checkout/cancel actions.
 */
export function useTiersUpgrade(): TiersUpgradeContextValue {
  const ctx = inject(TiersUpgradeContext, null)
  if (!ctx) {
    throw new Error('useTiersUpgrade must be used inside <TiersUpgradeSection>')
  }
  return ctx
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
 * - `'custom'`: custom slot/children reading state and actions from
 *   {@link useTiersUpgrade}.
 *
 * @returns The multi-tier billing section component.
 */
export const TiersUpgradeSection = defineComponent({
  name: 'TiersUpgradeSection',
  props: {
    children: null,
    className: String,
    headingId: String,
    dataMolId: String,
    layout: {
      type: String as PropType<TiersUpgradeLayout>,
      default: 'summary',
    },
    tiers: Array as PropType<readonly Tier[]>,
    currentPlanKey: {
      type: String as PropType<string | null>,
      default: undefined,
    },
    currentPlanName: {
      type: String as PropType<string | null>,
      default: undefined,
    },
    isFree: {
      type: Boolean,
      default: undefined,
    },
    autoRenews: {
      type: Boolean,
      default: undefined,
    },
    onSelectTier: Function as PropType<TiersUpgradeSectionProps['onSelectTier']>,
    onCancel: Function as PropType<TiersUpgradeSectionProps['onCancel']>,
    cancelDoneLabel: String,
    successFeedbackMs: {
      type: Number,
      default: 2500,
    },
    /**
     * How the page leaves for the checkout URL the server returns. Defaults
     * to a full-page navigation (`openUrl`, which refuses anything but
     * http(s)); pass an in-app browser opener on native.
     */
    redirectToCheckout: {
      type: Function as PropType<TiersUpgradeSectionProps['redirectToCheckout']>,
      required: false,
      default: openUrl,
    },
    variant: { type: String as PropType<'card' | 'plain'>, default: undefined },
    collapsible: { type: Boolean, default: undefined },
    defaultOpen: { type: Boolean, default: undefined },
    open: { type: Boolean, default: undefined },
    onOpenChange: Function as PropType<(open: boolean) => void>,
    summary: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    const { t } = useTranslation()
    const http = useHttpClient()

    const fetchedPlan: Ref<string | null> = ref(null)
    const fetchedPlanKey: Ref<string | null> = ref(null)
    const fetchedIsFree: Ref<boolean> = ref(true)
    const fetchedAutoRenews: Ref<boolean> = ref(true)
    const fetchedTiers: Ref<Tier[]> = ref([])
    const showUpgrade: Ref<boolean> = ref(false)
    const upgradeLoading: Ref<string | null> = ref(null)
    const upgradeError: Ref<string> = ref('')
    const cancelError: Ref<string> = ref('')
    const doneBanner: Ref<{ planKey: string; label: string } | null> = ref(null)
    let doneTimer: ReturnType<typeof setTimeout> | null = null

    /**
     * Briefly replaces a tier's action button with `label` after a successful action.
     *
     * @param targetPlanKey - The tier whose action button shows `label`.
     * @param label - Transient label to display, or undefined to skip.
     */
    const flashDone = (targetPlanKey: string, label: string | undefined): void => {
      if (!label) return
      if (doneTimer !== null) clearTimeout(doneTimer)
      doneBanner.value = { planKey: targetPlanKey, label }
      doneTimer = setTimeout(() => {
        doneBanner.value = null
        doneTimer = null
      }, props.successFeedbackMs)
    }

    const needsStatusFetch = computed(
      () =>
        props.currentPlanKey === undefined &&
        props.currentPlanName === undefined &&
        props.isFree === undefined,
    )
    const needsTiersFetch = computed(() => props.tiers === undefined)

    let cancelled = false
    // Only the latest load applies: a reload after cancel supersedes the one before it.
    let loads = 0
    /** Loads the plan and the tiers; failures keep what the section shows. */
    const load = (): void => {
      if (!needsStatusFetch.value && !needsTiersFetch.value) return
      const seq = ++loads
      void Promise.all([
        // Each fetch resolves null on failure; the .then handler then keeps the
        // defaults (no plan label, nothing for sale) instead of throwing.
        needsStatusFetch.value
          ? http
              .get<{
                planKey?: string
                name?: string
                isFree?: boolean
                autoRenews?: boolean
              }>('/api/billing/status')
              .catch((_error) => null)
          : Promise.resolve(null),
        needsTiersFetch.value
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
          if (cancelled || seq !== loads) return
          const status = statusRes?.data ?? null
          if (status?.name) fetchedPlan.value = status.name
          if (status?.planKey) fetchedPlanKey.value = status.planKey
          if (typeof status?.isFree === 'boolean') fetchedIsFree.value = status.isFree
          if (typeof status?.autoRenews === 'boolean') fetchedAutoRenews.value = status.autoRenews
          const list = tiersRes?.data?.data
          if (Array.isArray(list)) {
            fetchedTiers.value = list.map((tier) => ({
              planKey: tier.key,
              name: tier.name,
              ...(tier.description ? { description: tier.description } : {}),
              ...(Array.isArray(tier.features) ? { features: tier.features } : {}),
              prices: (tier.prices || []).map((p) => ({
                stripePriceId: p.stripePriceId ?? undefined,
                interval: p.period,
                priceLabel: p.price,
              })),
            }))
          }
        })
        .catch((_error) => {
          // Fetch failures already resolve to null above; this only guards the
          // mapping, keeping the section on its defaults rather than throwing.
        })
    }
    onMounted(load)
    watch([needsStatusFetch, needsTiersFetch], load)
    onUnmounted(() => {
      cancelled = true
      if (doneTimer !== null) clearTimeout(doneTimer)
    })

    const plan = computed(() =>
      props.currentPlanName !== undefined ? props.currentPlanName : fetchedPlan.value,
    )
    const planKey = computed(() =>
      props.currentPlanKey !== undefined ? props.currentPlanKey : fetchedPlanKey.value,
    )
    const isFree = computed(() => (props.isFree !== undefined ? props.isFree : fetchedIsFree.value))
    const autoRenews = computed(() =>
      props.autoRenews !== undefined ? props.autoRenews : fetchedAutoRenews.value,
    )
    const tiers = computed<readonly Tier[]>(() =>
      props.tiers !== undefined ? props.tiers : fetchedTiers.value,
    )

    const currentTier = computed(() =>
      planKey.value !== null
        ? tiers.value.find((tier) => tier.planKey === planKey.value)
        : undefined,
    )

    // Offers shown in the upgrade / change-plan modal:
    // - Any non-free tier the user is not currently on, AND
    // - The current paid tier when `autoRenews` is false (manual renewal).
    const modalOffers = computed(() =>
      tiers.value.flatMap((tier) => {
        const isCurrent = planKey.value !== null && tier.planKey === planKey.value
        const isFreeTier =
          tier.planKey === 'free' || (tier.prices.length === 0 && !tier.unavailable)
        if (isFreeTier) return []
        if (isCurrent && (isFree.value || autoRenews.value)) return []
        return tier.prices.map((price) => {
          const canCheckout =
            !tier.unavailable &&
            (Boolean(price.stripePriceId) ||
              (tier.unavailable === false && Boolean(props.onSelectTier)))
          return {
            tier,
            price,
            priceId: price.stripePriceId || `${tier.planKey}-${price.interval}`,
            isCurrent,
            canCheckout,
          }
        })
      }),
    )
    const hasBuyableOffers = computed(() => modalOffers.value.some((offer) => offer.canCheckout))
    const hasOtherBuyableOffers = computed(() =>
      modalOffers.value.some((offer) => !offer.isCurrent && offer.canCheckout),
    )
    const hasUnavailablePaidTiers = computed(
      () =>
        !hasBuyableOffers.value &&
        tiers.value.some(
          (tier) =>
            tier.planKey !== 'free' &&
            (tier.planKey !== planKey.value || (!isFree.value && !autoRenews.value)) &&
            (Boolean(tier.unavailable) ||
              (tier.unavailable !== false &&
                tier.prices.length > 0 &&
                tier.prices.every((price) => !price.stripePriceId))),
        ),
    )

    /**
     * Starts checkout for one price and leaves through the checkout URL;
     * a refusal shows the server's message.
     *
     * @param stripePriceId - The Stripe price to subscribe to.
     * @param tier - Optional tier metadata forwarded to `onSelectTier`.
     * @param price - Optional price metadata forwarded to `onSelectTier`.
     */
    const handleStartCheckout = async (
      stripePriceId: string,
      tier?: Tier,
      price?: TierPrice,
    ): Promise<void> => {
      upgradeError.value = ''
      upgradeLoading.value = stripePriceId || tier?.planKey || 'pending'
      try {
        if (props.onSelectTier && tier && price) {
          const result = await props.onSelectTier(tier, price)
          showUpgrade.value = false
          if (result !== false) flashDone(tier.planKey, tier.doneLabel)
          load()
          return
        }
        const res = await http.post<{ checkoutUrl?: string; updated?: boolean }>(
          '/api/billing/checkout',
          { priceId: stripePriceId },
        )
        const data = res.data
        if (data?.checkoutUrl) {
          props.redirectToCheckout(data.checkoutUrl)
          return
        }
        if (data?.updated) {
          showUpgrade.value = false
          if (tier) flashDone(tier.planKey, tier.doneLabel)
          load()
          return
        }
        upgradeError.value = t('settings.billing.checkoutFailed', undefined, {
          defaultValue: 'Could not start checkout.',
        })
      } catch (err) {
        upgradeError.value =
          serverErrorMessage(err) ??
          t('settings.billing.checkoutFailed', undefined, {
            defaultValue: 'Could not start checkout.',
          })
      } finally {
        upgradeLoading.value = null
      }
    }

    /**
     * Cancels the subscription, then reloads the plan the server now reports.
     *
     * @param targetTier - Optional tier card that triggered the downgrade/cancel action.
     */
    const handleCancelSubscription = async (targetTier?: Tier): Promise<void> => {
      cancelError.value = ''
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
        load()
      } catch (err) {
        cancelError.value =
          serverErrorMessage(err) ??
          t('settings.billing.cancelFailed', undefined, {
            defaultValue: 'Could not cancel.',
          })
      }
    }

    // Reactive getters keep injected consumers in sync without requiring `.value` reads.
    const contextValue: TiersUpgradeContextValue = {
      get plan() {
        return plan.value
      },
      get planKey() {
        return planKey.value
      },
      get isFree() {
        return isFree.value
      },
      get autoRenews() {
        return autoRenews.value
      },
      get tiers() {
        return tiers.value
      },
      get upgradeLoading() {
        return upgradeLoading.value
      },
      get upgradeError() {
        return upgradeError.value
      },
      get cancelError() {
        return cancelError.value
      },
      startCheckout: handleStartCheckout,
      cancelSubscription: handleCancelSubscription,
      openUpgradeModal: () => {
        showUpgrade.value = true
      },
      closeUpgradeModal: () => {
        showUpgrade.value = false
      },
    }
    provide(TiersUpgradeContext, contextValue)

    return (): VNodeChild => {
      const extraChildren = toChildArray(slots.default ? slots.default() : props.children)
      const section = h(
        SettingsSection,
        {
          title: t('settings.billing', undefined, { defaultValue: 'Billing' }),
          headingId: props.headingId,
          className: props.className,
          dataMolId: props.dataMolId,
          variant: props.variant,
          collapsible: props.collapsible,
          defaultOpen: props.defaultOpen,
          open: props.open,
          onOpenChange: props.onOpenChange,
          summary:
            props.summary ??
            (plan.value
              ? `${t('settings.plan', undefined, { defaultValue: 'Plan: ' })}${plan.value}`
              : undefined),
        },
        {
          default: () => [
            props.layout === 'summary'
              ? h('div', { class: cm.stack(1) }, [
                  h(Flex, { align: 'center', justify: 'between', gap: 'sm' }, () => [
                    // The plan line waits for the server: there is no plan name to guess.
                    plan.value
                      ? h('span', { class: cm.textSize('sm') }, [
                          t('settings.plan', undefined, { defaultValue: 'Plan: ' }),
                          h('strong', [plan.value]),
                        ])
                      : h('span'),
                    isFree.value
                      ? hasBuyableOffers.value
                        ? h(
                            Button,
                            {
                              variant: 'outline',
                              size: 'sm',
                              onClick: () => (showUpgrade.value = true),
                            },
                            () => [t('settings.upgrade', undefined, { defaultValue: 'Upgrade' })],
                          )
                        : hasUnavailablePaidTiers.value
                          ? h(
                              Button,
                              {
                                variant: 'outline',
                                size: 'sm',
                                disabled: true,
                                'data-mol-id': 'billing-unavailable',
                              },
                              () => [
                                t('settings.billing.unavailable', undefined, {
                                  defaultValue: 'Unavailable',
                                }),
                              ],
                            )
                          : null
                      : h(Flex, { align: 'center', gap: 'xs' }, () => [
                          hasBuyableOffers.value
                            ? h(
                                Button,
                                {
                                  variant: 'outline',
                                  size: 'sm',
                                  onClick: () => (showUpgrade.value = true),
                                  'data-mol-id': 'billing-change-plan',
                                },
                                () => [
                                  hasOtherBuyableOffers.value
                                    ? t('settings.billing.changePlan', undefined, {
                                        defaultValue: 'Change plan',
                                      })
                                    : t('settings.billing.renew', undefined, {
                                        defaultValue: 'Renew',
                                      }),
                                ],
                              )
                            : !autoRenews.value && hasUnavailablePaidTiers.value
                              ? h(
                                  Button,
                                  {
                                    variant: 'outline',
                                    size: 'sm',
                                    disabled: true,
                                    'data-mol-id': 'billing-unavailable',
                                  },
                                  () => [
                                    t('settings.billing.unavailable', undefined, {
                                      defaultValue: 'Unavailable',
                                    }),
                                  ],
                                )
                              : null,
                          autoRenews.value
                            ? h(ConfirmButton, {
                                variant: 'outline',
                                size: 'sm',
                                label: t('settings.billing.cancel', undefined, {
                                  defaultValue: 'Cancel',
                                }),
                                confirmLabel: t('settings.billing.cancelConfirm', undefined, {
                                  defaultValue: 'Cancel your subscription?',
                                }),
                                onConfirm: handleCancelSubscription,
                                'data-mol-id': 'billing-cancel-subscription',
                              })
                            : null,
                        ]),
                  ]),
                  currentTier.value?.statusNote
                    ? h(
                        'p',
                        {
                          'data-mol-id': `tier-status-${currentTier.value.planKey}`,
                          class: cm.cn(cm.textSize('xs'), cm.textMuted),
                        },
                        [currentTier.value.statusNote],
                      )
                    : null,
                ])
              : null,
            props.layout === 'cards'
              ? h(
                  'div',
                  { class: cm.stack(3), 'data-mol-id': 'tier-cards' },
                  tiers.value.map((tier) => {
                    const isCurrent = planKey.value !== null && tier.planKey === planKey.value
                    const primaryPrice = tier.prices[0]
                    const isFreeTier =
                      tier.planKey === 'free' || (tier.prices.length === 0 && !tier.unavailable)
                    const hasCheckout = Boolean(
                      !tier.unavailable &&
                      primaryPrice &&
                      (Boolean(primaryPrice.stripePriceId) ||
                        (tier.unavailable === false && Boolean(props.onSelectTier))),
                    )
                    const canRenew = isCurrent && !isFreeTier && !autoRenews.value && hasCheckout
                    const canDowngrade = !isCurrent && isFreeTier && !isFree.value
                    const canPurchase = !isCurrent && !isFreeTier && hasCheckout
                    const showUnavailable =
                      (!isCurrent && !isFreeTier && !canPurchase) ||
                      (isCurrent && !isFreeTier && !autoRenews.value && !canRenew)
                    const loadingKey = primaryPrice?.stripePriceId || tier.planKey
                    const doneLabel =
                      doneBanner.value?.planKey === tier.planKey ? doneBanner.value.label : null

                    return h(
                      'article',
                      {
                        key: tier.planKey,
                        'aria-current': isCurrent ? 'true' : undefined,
                        'data-mol-id': `tier-card-${tier.planKey}`,
                        'data-current': isCurrent ? 'true' : undefined,
                        class: cm.cn(
                          cm.borderAll,
                          cm.cornerRadius('md'),
                          cm.sp('p', 3),
                          cm.stack(2),
                          isCurrent ? cm.borderColor('primary') : undefined,
                        ),
                      },
                      [
                        h(Flex, { align: 'center', justify: 'between', gap: 'sm' }, () => [
                          h(Flex, { align: 'center', gap: 'xs' }, () => [
                            h(
                              'h4',
                              { class: cm.cn(cm.textSize('sm'), cm.fontWeight('semibold')) },
                              [tier.name],
                            ),
                            isCurrent
                              ? h(
                                  Badge,
                                  { color: 'primary', size: 'sm', 'data-mol-id': 'tier-current' },
                                  () => [
                                    t('settings.billing.current', undefined, {
                                      defaultValue: 'Current',
                                    }),
                                  ],
                                )
                              : null,
                          ]),
                          primaryPrice?.priceLabel
                            ? h(
                                'span',
                                {
                                  'data-mol-id': `tier-price-${tier.planKey}`,
                                  class: cm.cn(cm.textSize('sm'), cm.fontWeight('semibold')),
                                },
                                [primaryPrice.priceLabel],
                              )
                            : null,
                        ]),
                        tier.description
                          ? h('p', { class: cm.cn(cm.textSize('xs'), cm.textMuted) }, [
                              tier.description,
                            ])
                          : null,
                        tier.features && tier.features.length > 0
                          ? h(
                              'ul',
                              { class: cm.stack(1) },
                              tier.features.map((feature) => {
                                const label = typeof feature === 'string' ? feature : feature.label
                                const included =
                                  typeof feature === 'string' ? true : feature.included !== false
                                return h(
                                  'li',
                                  { key: label, 'data-included': included ? 'true' : 'false' },
                                  [
                                    h(
                                      'span',
                                      {
                                        'aria-label': included
                                          ? undefined
                                          : t(
                                              'settings.billing.featureNotIncluded',
                                              { feature: label },
                                              { defaultValue: 'Not included: {{feature}}' },
                                            ),
                                        class: cm.cn(
                                          cm.textSize('xs'),
                                          included ? cm.textMuted : cm.textSubtle,
                                        ),
                                      },
                                      [included ? label : `− ${label}`],
                                    ),
                                  ],
                                )
                              }),
                            )
                          : null,
                        tier.statusNote
                          ? h(
                              'p',
                              {
                                'data-mol-id': `tier-status-${tier.planKey}`,
                                class: cm.cn(cm.textSize('xs'), cm.textMuted),
                              },
                              [tier.statusNote],
                            )
                          : null,
                        doneLabel
                          ? h(
                              Button,
                              {
                                size: 'sm',
                                fullWidth: true,
                                disabled: true,
                                'data-mol-id': `tier-action-${tier.planKey}`,
                              },
                              () => [doneLabel],
                            )
                          : canDowngrade
                            ? h(
                                Button,
                                {
                                  variant: 'outline',
                                  size: 'sm',
                                  fullWidth: true,
                                  onClick: () => void handleCancelSubscription(tier),
                                  'data-mol-id': `tier-action-${tier.planKey}`,
                                },
                                () => [
                                  tier.actionLabels?.downgrade ??
                                    tier.actionLabel ??
                                    t('settings.billing.downgrade', undefined, {
                                      defaultValue: 'Downgrade',
                                    }),
                                ],
                              )
                            : canRenew && primaryPrice
                              ? h(
                                  Button,
                                  {
                                    size: 'sm',
                                    fullWidth: true,
                                    loading: upgradeLoading.value === loadingKey,
                                    onClick: () =>
                                      void handleStartCheckout(
                                        primaryPrice.stripePriceId ?? '',
                                        tier,
                                        primaryPrice,
                                      ),
                                    'data-mol-id': `tier-action-${tier.planKey}`,
                                  },
                                  () => [
                                    tier.actionLabels?.renew ??
                                      tier.actionLabel ??
                                      t('settings.billing.renew', undefined, {
                                        defaultValue: 'Renew',
                                      }),
                                  ],
                                )
                              : canPurchase && primaryPrice
                                ? h(
                                    Button,
                                    {
                                      size: 'sm',
                                      fullWidth: true,
                                      loading: upgradeLoading.value === loadingKey,
                                      onClick: () =>
                                        void handleStartCheckout(
                                          primaryPrice.stripePriceId ?? '',
                                          tier,
                                          primaryPrice,
                                        ),
                                      'data-mol-id': `tier-action-${tier.planKey}`,
                                    },
                                    () => [
                                      tier.actionLabels?.subscribe ??
                                        tier.actionLabel ??
                                        t('settings.billing.subscribe', undefined, {
                                          defaultValue: 'Subscribe',
                                        }),
                                    ],
                                  )
                                : showUnavailable
                                  ? h(
                                      Button,
                                      {
                                        variant: 'outline',
                                        size: 'sm',
                                        fullWidth: true,
                                        disabled: true,
                                        'data-mol-id': `tier-action-${tier.planKey}`,
                                      },
                                      () => [
                                        tier.actionLabels?.unavailable ??
                                          t('settings.billing.unavailable', undefined, {
                                            defaultValue: 'Unavailable',
                                          }),
                                      ],
                                    )
                                  : null,
                      ],
                    )
                  }),
                )
              : null,
            props.layout !== 'summary' && upgradeError.value
              ? h(Alert, { status: 'error', className: cm.sp('mt', 3) }, () => [upgradeError.value])
              : null,
            cancelError.value
              ? h(Alert, { status: 'error', className: cm.sp('mt', 3) }, () => [cancelError.value])
              : null,
            ...(extraChildren.length > 0
              ? props.layout === 'custom'
                ? extraChildren
                : [h('div', { class: cm.sp('mt', 3) }, extraChildren)]
              : []),
          ],
        },
      )

      if (props.layout !== 'summary' && props.layout !== 'custom') return [section]

      return [
        section,
        h(
          Modal,
          {
            open: showUpgrade.value,
            onClose: () => (showUpgrade.value = false),
            title: t('settings.billing.upgradeTitle', undefined, {
              defaultValue: 'Upgrade your plan',
            }),
          },
          {
            default: () => [
              upgradeError.value
                ? h(Alert, { status: 'error', className: cm.sp('mb', 4) }, () => [
                    upgradeError.value,
                  ])
                : null,
              h(
                'ul',
                { class: cm.stack(3) },
                modalOffers.value.map(({ tier, price, priceId, isCurrent, canCheckout }) =>
                  h(
                    'li',
                    {
                      key: `${tier.planKey}-${priceId}`,
                      class: cm.cn(cm.sp('p', 4), cm.stack(2)),
                      'data-mol-id': `tier-modal-option-${tier.planKey}`,
                    },
                    [
                      h(Flex, { align: 'center', justify: 'between', gap: 'sm' }, () => [
                        h('div', [
                          h(Flex, { align: 'center', gap: 'xs' }, () => [
                            h('p', { class: cm.fontWeight('semibold') }, [
                              `${tier.name} (${price.interval})`,
                            ]),
                            isCurrent
                              ? h(
                                  Badge,
                                  { color: 'primary', size: 'sm', 'data-mol-id': 'tier-current' },
                                  () => [
                                    t('settings.billing.current', undefined, {
                                      defaultValue: 'Current',
                                    }),
                                  ],
                                )
                              : null,
                          ]),
                          h(
                            'p',
                            {
                              'data-mol-id': `tier-price-${tier.planKey}`,
                              class: cm.cn(cm.textSize('xs'), cm.textMuted),
                            },
                            [price.priceLabel],
                          ),
                        ]),
                        canCheckout
                          ? h(
                              Button,
                              {
                                size: 'sm',
                                loading: upgradeLoading.value === priceId,
                                onClick: () =>
                                  void handleStartCheckout(price.stripePriceId ?? '', tier, price),
                                'data-mol-id': `tier-modal-action-${tier.planKey}`,
                              },
                              () => [
                                isCurrent
                                  ? (tier.actionLabels?.renew ??
                                    tier.actionLabel ??
                                    t('settings.billing.renew', undefined, {
                                      defaultValue: 'Renew',
                                    }))
                                  : (tier.actionLabels?.subscribe ??
                                    tier.actionLabel ??
                                    t('settings.billing.subscribe', undefined, {
                                      defaultValue: 'Subscribe',
                                    })),
                              ],
                            )
                          : h(
                              Button,
                              {
                                variant: 'outline',
                                size: 'sm',
                                disabled: true,
                                'data-mol-id': `tier-modal-action-${tier.planKey}`,
                              },
                              () => [
                                tier.actionLabels?.unavailable ??
                                  t('settings.billing.unavailable', undefined, {
                                    defaultValue: 'Unavailable',
                                  }),
                              ],
                            ),
                      ]),
                      tier.description
                        ? h('p', { class: cm.cn(cm.textSize('xs'), cm.textMuted) }, [
                            tier.description,
                          ])
                        : null,
                      tier.features && tier.features.length > 0
                        ? h(
                            'ul',
                            { class: cm.stack(1) },
                            tier.features.map((feature) => {
                              const label = typeof feature === 'string' ? feature : feature.label
                              const included =
                                typeof feature === 'string' ? true : feature.included !== false
                              return h(
                                'li',
                                { key: label, 'data-included': included ? 'true' : 'false' },
                                [
                                  h(
                                    'span',
                                    {
                                      'aria-label': included
                                        ? undefined
                                        : t(
                                            'settings.billing.featureNotIncluded',
                                            { feature: label },
                                            { defaultValue: 'Not included: {{feature}}' },
                                          ),
                                      class: cm.cn(
                                        cm.textSize('xs'),
                                        included ? cm.textMuted : cm.textSubtle,
                                      ),
                                    },
                                    [included ? label : `− ${label}`],
                                  ),
                                ],
                              )
                            }),
                          )
                        : null,
                      tier.statusNote
                        ? h(
                            'p',
                            {
                              'data-mol-id': `tier-status-${tier.planKey}`,
                              class: cm.cn(cm.textSize('xs'), cm.textMuted),
                            },
                            [tier.statusNote],
                          )
                        : null,
                    ],
                  ),
                ),
              ),
            ],
          },
        ),
      ]
    }
  },
})
