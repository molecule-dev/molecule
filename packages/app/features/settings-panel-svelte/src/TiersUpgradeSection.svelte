<!--
  TiersUpgradeSection: billing section with full multi-tier upgrade flow.

  Replaces the simpler `BillingSection` for apps backed by
  `@molecule/api-payments-stripe` + `@molecule/api-resource-payment` — loads
  the user's current plan from `/api/billing/status`, loads available tiers
  from `/api/billing/tiers`, and renders either:
  - `'summary'` (default): a current-plan row plus an Upgrade modal / Cancel button.
  - `'cards'`: inline plan cards with features, current-plan badge, and
    Purchase / Renew / Downgrade actions.
  - `'custom'`: custom children reading live state and actions from
    `useTiersUpgrade()` via Svelte context.
-->
<script lang="ts">
  import { onDestroy, setContext } from 'svelte'

  import { serverErrorMessage } from '@molecule/app-http'
  import { useHttpClient, useTranslation } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'
  import { Alert, Badge, Button, ConfirmButton, Flex, Modal } from '@molecule/app-ui-svelte'
  import { openUrl } from '@molecule/app-utilities'

  import { TiersUpgradeContext } from './context.js'
  import SettingsSection from './SettingsSection.svelte'
  import type { Tier, TierFeature, TierPrice, TiersUpgradeSectionProps } from './types.js'

  const {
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
  }: TiersUpgradeSectionProps = $props()

  const cm = $derived(getClassMap())
  const { t } = useTranslation()
  const http = useHttpClient()

  let fetchedPlan = $state<string | null>(null)
  let fetchedPlanKey = $state<string | null>(null)
  let fetchedIsFree = $state(true)
  let fetchedAutoRenews = $state(true)
  let fetchedTiers = $state<Tier[]>([])
  // Bumped after a cancel or update so the effect reloads the plan the server now reports.
  let statusVersion = $state(0)
  let showUpgrade = $state(false)
  let upgradeLoading = $state<string | null>(null)
  let upgradeError = $state('')
  let cancelError = $state('')
  let doneBanner = $state<{ planKey: string; label: string } | null>(null)
  let doneTimer: ReturnType<typeof setTimeout> | null = null

  onDestroy(() => {
    if (doneTimer !== null) {
      clearTimeout(doneTimer)
      doneTimer = null
    }
  })

  const flashDone = (targetPlanKey: string, label: string | undefined): void => {
    if (!label) return
    if (doneTimer !== null) clearTimeout(doneTimer)
    doneBanner = { planKey: targetPlanKey, label }
    doneTimer = setTimeout(() => {
      doneBanner = null
      doneTimer = null
    }, successFeedbackMs)
  }

  const needsStatusFetch = $derived(
    currentPlanKey === undefined && currentPlanName === undefined && controlledIsFree === undefined,
  )
  const needsTiersFetch = $derived(controlledTiers === undefined)

  $effect(() => {
    // Read so a bump re-runs the load (the cleanup drops the earlier one).
    void statusVersion
    if (!needsStatusFetch && !needsTiersFetch) return
    let cancelled = false
    void Promise.all([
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
        if (status?.name) fetchedPlan = status.name
        if (status?.planKey) fetchedPlanKey = status.planKey
        if (typeof status?.isFree === 'boolean') fetchedIsFree = status.isFree
        if (typeof status?.autoRenews === 'boolean') fetchedAutoRenews = status.autoRenews
        const list = tiersRes?.data?.data
        if (Array.isArray(list)) {
          fetchedTiers = list.map((tier) => ({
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
    return () => {
      cancelled = true
    }
  })

  const plan = $derived(currentPlanName !== undefined ? currentPlanName : fetchedPlan)
  const planKey = $derived(currentPlanKey !== undefined ? currentPlanKey : fetchedPlanKey)
  const isFree = $derived(controlledIsFree !== undefined ? controlledIsFree : fetchedIsFree)
  const autoRenews = $derived(
    controlledAutoRenews !== undefined ? controlledAutoRenews : fetchedAutoRenews,
  )
  const tiers = $derived<readonly Tier[]>(
    controlledTiers !== undefined ? controlledTiers : fetchedTiers,
  )

  const currentTier = $derived(
    planKey !== null ? tiers.find((tier) => tier.planKey === planKey) : undefined,
  )

  // Offers shown in the upgrade / change-plan modal:
  // - Any non-free tier the user is not currently on, AND
  // - The current paid tier when `autoRenews` is false (manual renewal).
  const modalOffers = $derived(
    tiers.flatMap((tier) => {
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
    }),
  )
  const hasBuyableOffers = $derived(modalOffers.some((offer) => offer.canCheckout))
  const hasOtherBuyableOffers = $derived(
    modalOffers.some((offer) => !offer.isCurrent && offer.canCheckout),
  )
  const hasUnavailablePaidTiers = $derived(
    !hasBuyableOffers &&
      tiers.some(
        (tier) =>
          tier.planKey !== 'free' &&
          (tier.planKey !== planKey || (!isFree && !autoRenews)) &&
          (Boolean(tier.unavailable) ||
            (tier.unavailable !== false &&
              tier.prices.length > 0 &&
              tier.prices.every((price) => !price.stripePriceId))),
      ),
  )

  const handleStartCheckout = async (
    stripePriceId: string,
    tier?: Tier,
    price?: TierPrice,
  ): Promise<void> => {
    upgradeError = ''
    upgradeLoading = stripePriceId || tier?.planKey || 'pending'
    try {
      if (onSelectTier && tier && price) {
        const result = await onSelectTier(tier, price)
        showUpgrade = false
        if (result !== false) flashDone(tier.planKey, tier.doneLabel)
        statusVersion += 1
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
        showUpgrade = false
        if (tier) flashDone(tier.planKey, tier.doneLabel)
        statusVersion += 1
        return
      }
      upgradeError = t('settings.billing.checkoutFailed', undefined, {
        defaultValue: 'Could not start checkout.',
      })
    } catch (err) {
      upgradeError =
        serverErrorMessage(err) ??
        t('settings.billing.checkoutFailed', undefined, {
          defaultValue: 'Could not start checkout.',
        })
    } finally {
      upgradeLoading = null
    }
  }

  const handleCancelSubscription = async (targetTier?: Tier): Promise<void> => {
    cancelError = ''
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
      statusVersion += 1
    } catch (err) {
      cancelError =
        serverErrorMessage(err) ??
        t('settings.billing.cancelFailed', undefined, {
          defaultValue: 'Could not cancel.',
        })
    }
  }

  // Publish live getter-backed state + actions via Svelte context so custom
  // children reading `useTiersUpgrade()` track reactive updates automatically.
  setContext(TiersUpgradeContext, {
    get plan() {
      return plan
    },
    get planKey() {
      return planKey
    },
    get isFree() {
      return isFree
    },
    get autoRenews() {
      return autoRenews
    },
    get tiers() {
      return tiers
    },
    get upgradeLoading() {
      return upgradeLoading
    },
    get upgradeError() {
      return upgradeError
    },
    get cancelError() {
      return cancelError
    },
    startCheckout: handleStartCheckout,
    cancelSubscription: handleCancelSubscription,
    openUpgradeModal: () => {
      showUpgrade = true
    },
    closeUpgradeModal: () => {
      showUpgrade = false
    },
  })
</script>

<SettingsSection
  title={t('settings.billing', undefined, { defaultValue: 'Billing' })}
  {headingId}
  {className}
  {dataMolId}
  {variant}
  {collapsible}
  {defaultOpen}
  {open}
  {onOpenChange}
  summary={summary ??
    (plan ? `${t('settings.plan', undefined, { defaultValue: 'Plan: ' })}${plan}` : undefined)}
>
  {#if layout === 'summary'}
    <div class={cm.stack(1)}>
      <Flex align="center" justify="between" gap="sm">
        <!-- The plan line waits for the server: there is no plan name to guess. -->
        {#if plan}
          <span class={cm.textSize('sm')}
            >{t('settings.plan', undefined, { defaultValue: 'Plan: ' })}<strong>{plan}</strong
            ></span
          >
        {:else}
          <span></span>
        {/if}
        {#if isFree}
          {#if hasBuyableOffers}
            <Button variant="outline" size="sm" onClick={() => (showUpgrade = true)}>
              {t('settings.upgrade', undefined, { defaultValue: 'Upgrade' })}
            </Button>
          {:else if hasUnavailablePaidTiers}
            <Button variant="outline" size="sm" disabled data-mol-id="billing-unavailable">
              {t('settings.billing.unavailable', undefined, { defaultValue: 'Unavailable' })}
            </Button>
          {/if}
        {:else}
          <Flex align="center" gap="xs">
            {#if hasBuyableOffers}
              <Button
                variant="outline"
                size="sm"
                onClick={() => (showUpgrade = true)}
                data-mol-id="billing-change-plan"
              >
                {hasOtherBuyableOffers
                  ? t('settings.billing.changePlan', undefined, {
                      defaultValue: 'Change plan',
                    })
                  : t('settings.billing.renew', undefined, { defaultValue: 'Renew' })}
              </Button>
            {:else if !autoRenews && hasUnavailablePaidTiers}
              <Button variant="outline" size="sm" disabled data-mol-id="billing-unavailable">
                {t('settings.billing.unavailable', undefined, { defaultValue: 'Unavailable' })}
              </Button>
            {/if}
            {#if autoRenews}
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
            {/if}
          </Flex>
        {/if}
      </Flex>
      {#if currentTier?.statusNote}
        <p
          data-mol-id={`tier-status-${currentTier.planKey}`}
          class={cm.cn(cm.textSize('xs'), cm.textMuted)}
        >
          {currentTier.statusNote}
        </p>
      {/if}
    </div>
  {/if}

  {#if layout === 'cards'}
    <div class={cm.stack(3)} data-mol-id="tier-cards">
      {#each tiers as tier (tier.planKey)}
        {@const isCurrent = planKey !== null && tier.planKey === planKey}
        {@const primaryPrice = tier.prices[0]}
        {@const isFreeTier =
          tier.planKey === 'free' || (tier.prices.length === 0 && !tier.unavailable)}
        {@const hasCheckout = Boolean(
          !tier.unavailable &&
          primaryPrice &&
          (Boolean(primaryPrice.stripePriceId) ||
            (tier.unavailable === false && Boolean(onSelectTier))),
        )}
        {@const canRenew = isCurrent && !isFreeTier && !autoRenews && hasCheckout}
        {@const canDowngrade = !isCurrent && isFreeTier && !isFree}
        {@const canPurchase = !isCurrent && !isFreeTier && hasCheckout}
        {@const showUnavailable =
          (!isCurrent && !isFreeTier && !canPurchase) ||
          (isCurrent && !isFreeTier && !autoRenews && !canRenew)}
        {@const loadingKey = primaryPrice?.stripePriceId || tier.planKey}
        {@const doneLabel = doneBanner?.planKey === tier.planKey ? doneBanner.label : null}
        <article
          aria-current={isCurrent ? 'true' : undefined}
          data-mol-id={`tier-card-${tier.planKey}`}
          data-current={isCurrent ? 'true' : undefined}
          class={cm.cn(
            cm.borderAll,
            cm.cornerRadius('md'),
            cm.sp('p', 3),
            cm.stack(2),
            isCurrent ? cm.borderColor('primary') : undefined,
          )}
        >
          <Flex align="center" justify="between" gap="sm">
            <Flex align="center" gap="xs">
              <h4 class={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'))}>
                {tier.name}
              </h4>
              {#if isCurrent}
                <Badge color="primary" size="sm" data-mol-id="tier-current">
                  {t('settings.billing.current', undefined, { defaultValue: 'Current' })}
                </Badge>
              {/if}
            </Flex>
            {#if primaryPrice?.priceLabel}
              <span
                data-mol-id={`tier-price-${tier.planKey}`}
                class={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'))}
              >
                {primaryPrice.priceLabel}
              </span>
            {/if}
          </Flex>
          {#if tier.description}
            <p class={cm.cn(cm.textSize('xs'), cm.textMuted)}>{tier.description}</p>
          {/if}
          {#if tier.features && tier.features.length > 0}
            <ul class={cm.stack(1)}>
              {#each tier.features as feature (typeof feature === 'string' ? feature : feature.label)}
                {@const label = typeof feature === 'string' ? feature : feature.label}
                {@const included = typeof feature === 'string' ? true : feature.included !== false}
                <li data-included={included ? 'true' : 'false'}>
                  <span
                    aria-label={included
                      ? undefined
                      : t(
                          'settings.billing.featureNotIncluded',
                          { feature: label },
                          { defaultValue: 'Not included: {{feature}}' },
                        )}
                    class={cm.cn(cm.textSize('xs'), included ? cm.textMuted : cm.textSubtle)}
                  >
                    {included ? label : `− ${label}`}
                  </span>
                </li>
              {/each}
            </ul>
          {/if}
          {#if tier.statusNote}
            <p
              data-mol-id={`tier-status-${tier.planKey}`}
              class={cm.cn(cm.textSize('xs'), cm.textMuted)}
            >
              {tier.statusNote}
            </p>
          {/if}
          {#if doneLabel}
            <Button size="sm" fullWidth disabled data-mol-id={`tier-action-${tier.planKey}`}>
              {doneLabel}
            </Button>
          {:else if canDowngrade}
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
          {:else if canRenew && primaryPrice}
            <Button
              size="sm"
              fullWidth
              loading={upgradeLoading === loadingKey}
              onClick={() =>
                void handleStartCheckout(primaryPrice.stripePriceId ?? '', tier, primaryPrice)}
              data-mol-id={`tier-action-${tier.planKey}`}
            >
              {tier.actionLabels?.renew ??
                tier.actionLabel ??
                t('settings.billing.renew', undefined, { defaultValue: 'Renew' })}
            </Button>
          {:else if canPurchase && primaryPrice}
            <Button
              size="sm"
              fullWidth
              loading={upgradeLoading === loadingKey}
              onClick={() =>
                void handleStartCheckout(primaryPrice.stripePriceId ?? '', tier, primaryPrice)}
              data-mol-id={`tier-action-${tier.planKey}`}
            >
              {tier.actionLabels?.subscribe ??
                tier.actionLabel ??
                t('settings.billing.subscribe', undefined, { defaultValue: 'Subscribe' })}
            </Button>
          {:else if showUnavailable}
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
          {/if}
        </article>
      {/each}
    </div>
  {/if}

  {#if layout !== 'summary' && upgradeError}
    <Alert status="error" className={cm.sp('mt', 3)}>
      {upgradeError}
    </Alert>
  {/if}
  {#if cancelError}
    <Alert status="error" className={cm.sp('mt', 3)}>
      {cancelError}
    </Alert>
  {/if}
  {#if typeof children === 'function'}
    {#if layout === 'custom'}
      {@render children?.()}
    {:else}
      <div class={cm.sp('mt', 3)}>{@render children?.()}</div>
    {/if}
  {:else if children !== undefined && children !== null}
    {#if layout === 'custom'}
      {children}
    {:else}
      <div class={cm.sp('mt', 3)}>{children}</div>
    {/if}
  {/if}
</SettingsSection>

{#if layout === 'summary' || layout === 'custom'}
  <Modal
    open={showUpgrade}
    onClose={() => (showUpgrade = false)}
    title={t('settings.billing.upgradeTitle', undefined, {
      defaultValue: 'Upgrade your plan',
    })}
  >
    {#if upgradeError}
      <Alert status="error" className={cm.sp('mb', 4)}>
        {upgradeError}
      </Alert>
    {/if}
    <ul class={cm.stack(3)}>
      {#each modalOffers as { tier, price, priceId, isCurrent, canCheckout } (`${tier.planKey}-${priceId}`)}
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
                {#if isCurrent}
                  <Badge color="primary" size="sm" data-mol-id="tier-current">
                    {t('settings.billing.current', undefined, { defaultValue: 'Current' })}
                  </Badge>
                {/if}
              </Flex>
              <p
                data-mol-id={`tier-price-${tier.planKey}`}
                class={cm.cn(cm.textSize('xs'), cm.textMuted)}
              >
                {price.priceLabel}
              </p>
            </div>
            {#if canCheckout}
              <Button
                size="sm"
                loading={upgradeLoading === priceId}
                onClick={() => void handleStartCheckout(price.stripePriceId ?? '', tier, price)}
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
            {:else}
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
            {/if}
          </Flex>
          {#if tier.description}
            <p class={cm.cn(cm.textSize('xs'), cm.textMuted)}>
              {tier.description}
            </p>
          {/if}
          {#if tier.features && tier.features.length > 0}
            <ul class={cm.stack(1)}>
              {#each tier.features as feature (typeof feature === 'string' ? feature : feature.label)}
                {@const label = typeof feature === 'string' ? feature : feature.label}
                {@const included = typeof feature === 'string' ? true : feature.included !== false}
                <li data-included={included ? 'true' : 'false'}>
                  <span
                    aria-label={included
                      ? undefined
                      : t(
                          'settings.billing.featureNotIncluded',
                          { feature: label },
                          { defaultValue: 'Not included: {{feature}}' },
                        )}
                    class={cm.cn(cm.textSize('xs'), included ? cm.textMuted : cm.textSubtle)}
                  >
                    {included ? label : `− ${label}`}
                  </span>
                </li>
              {/each}
            </ul>
          {/if}
          {#if tier.statusNote}
            <p
              data-mol-id={`tier-status-${tier.planKey}`}
              class={cm.cn(cm.textSize('xs'), cm.textMuted)}
            >
              {tier.statusNote}
            </p>
          {/if}
        </li>
      {/each}
    </ul>
  </Modal>
{/if}
