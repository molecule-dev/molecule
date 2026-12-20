/**
 * TiersUpgradeSection component (React parity).
 *
 * @module
 */

import {
  Component,
  computed,
  DestroyRef,
  effect,
  ElementRef,
  EventEmitter,
  inject,
  type OnDestroy,
  type OnInit,
  Output,
  signal,
  untracked,
  ViewChild,
} from '@angular/core'

import {
  MolPlacement,
  placeContentBefore,
  setElementPresent,
  useHttpClient,
  usePlacement,
  useTranslation,
} from '@molecule/app-angular'
import { serverErrorMessage } from '@molecule/app-http'
import type { UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'
import { Alert, Badge, Button, ConfirmButton, Flex, Modal } from '@molecule/app-ui-angular'
import { openUrl } from '@molecule/app-utilities'

import { SettingsSection } from './settings-section.component.js'
import { provideTiersUpgradeContext, tiersUpgradeDomContext } from './tiers-upgrade-context.js'
import type {
  Tier,
  TierFeature,
  TierPrice,
  TiersUpgradeContextValue,
  TiersUpgradeLayout,
  TiersUpgradeSectionProps,
} from './types.js'

export type {
  Tier,
  TierActionLabels,
  TierFeature,
  TierPrice,
  TiersUpgradeContextValue,
  TiersUpgradeLayout,
} from './types.js'

/**
 * Names the billing context `TiersUpgradeSection` publishes and projected
 * children consume via {@link useTiersUpgrade}. Angular's counterpart is the
 * DOM-scoped registration on the section's host element; this constant
 * documents and keys that contract.
 */
export const TiersUpgradeContext = 'molecule-tiers-upgrade-context'

/**
 * Read the enclosing `<TiersUpgradeSection>` state and actions from custom
 * child components (for example custom plan cards projected inside
 * `<mol-tiers-upgrade-section layout="custom">…</mol-tiers-upgrade-section>`).
 *
 * The lookup is deferred to property reads so projected children resolve the
 * enclosing section reliably and remain reactive to live signal updates.
 *
 * @returns The section's live billing state and checkout/cancel actions.
 */
export function useTiersUpgrade(): TiersUpgradeContextValue {
  const host = inject(ElementRef).nativeElement as HTMLElement
  const resolve = (): TiersUpgradeContextValue => {
    const value = tiersUpgradeDomContext.find(host)
    if (!value) {
      throw new Error('useTiersUpgrade must be used inside <TiersUpgradeSection>')
    }
    return value
  }
  return {
    get plan(): string | null {
      return resolve().plan
    },
    get planKey(): string | null {
      return resolve().planKey
    },
    get isFree(): boolean {
      return resolve().isFree
    },
    get autoRenews(): boolean {
      return resolve().autoRenews
    },
    get tiers(): readonly Tier[] {
      return resolve().tiers
    },
    get upgradeLoading(): string | null {
      return resolve().upgradeLoading
    },
    get upgradeError(): string {
      return resolve().upgradeError
    },
    get cancelError(): string {
      return resolve().cancelError
    },
    get startCheckout(): TiersUpgradeContextValue['startCheckout'] {
      return resolve().startCheckout
    },
    get cancelSubscription(): TiersUpgradeContextValue['cancelSubscription'] {
      return resolve().cancelSubscription
    },
    get openUpgradeModal(): () => void {
      return resolve().openUpgradeModal
    },
    get closeUpgradeModal(): () => void {
      return resolve().closeUpgradeModal
    },
  }
}

const EXCLUDED_FEATURE_PREFIX = `${String.fromCodePoint(0x2212)} `

interface NormalizedTierFeature {
  label: string
  included: boolean
}

interface ModalOfferViewModel {
  key: string
  tier: Tier
  price: TierPrice
  priceId: string
  isCurrent: boolean
  canCheckout: boolean
  features: NormalizedTierFeature[]
}

/**
 * Normalizes a tier's feature entries into `{ label, included }` descriptors.
 * @param features - Raw tier features from a {@link Tier}.
 * @returns Normalized feature list.
 */
function normalizeTierFeatures(
  features?: readonly (string | TierFeature)[],
): NormalizedTierFeature[] {
  return (features ?? []).map((feature) =>
    typeof feature === 'string'
      ? { label: feature, included: true }
      : { label: feature.label, included: feature.included !== false },
  )
}

interface TierCardViewModel {
  tier: Tier
  isCurrent: boolean
  primaryPrice?: TierPrice
  features: NormalizedTierFeature[]
  canRenew: boolean
  canDowngrade: boolean
  canPurchase: boolean
  showUnavailable: boolean
  loadingKey: string
  doneLabel: string | null
}

/**
 * TiersUpgradeSection component.
 *
 * Billing section with full multi-tier upgrade flow. React's root is a
 * fragment (the `<section>` plus the upgrade modal), so those nodes render in
 * the host's place and the host itself never appears in the page.
 *
 * Replaces the simpler `BillingSection` for apps backed by
 * `@molecule/api-payments-stripe` + `@molecule/api-resource-payment` — loads
 * the user's current plan from `/api/billing/status`, loads available tiers
 * from `/api/billing/tiers`, and renders either:
 * - `'summary'` (default): a current-plan row plus an Upgrade modal / Cancel button.
 * - `'cards'`: inline plan cards with features, current-plan badge, and
 *   Purchase / Renew / Downgrade actions.
 * - `'custom'`: projected children reading state and actions from
 *   {@link useTiersUpgrade}.
 */
@Component({
  selector: 'mol-tiers-upgrade-section',
  standalone: true,
  hostDirectives: [MolPlacement],
  imports: [Alert, Badge, Button, ConfirmButton, Flex, Modal, SettingsSection],
  inputs: [
    'redirectToCheckout',
    'className',
    'headingId',
    'dataMolId',
    'variant',
    'collapsible',
    'defaultOpen',
    'open',
    'onOpenChange',
    'summary',
    'layout',
    'tiers',
    'currentPlanKey',
    'currentPlanName',
    'isFree',
    'autoRenews',
    'onSelectTier',
    'onCancel',
    'cancelDoneLabel',
    'successFeedbackMs',
  ],
  outputs: ['openChange'],
  template: `<section
      mol-settings-section
      [title]="t('settings.billing', undefined, { defaultValue: 'Billing' })"
      [headingId]="headingId"
      [className]="className"
      [dataMolId]="dataMolId"
      [variant]="variant"
      [collapsible]="collapsible"
      [defaultOpen]="defaultOpen"
      [open]="open"
      [onOpenChange]="forwardOpenChange"
      [summary]="autoSummary()"
    >
      @if (effectiveLayout() === 'summary') {
        <div [class]="cm.stack(1)">
          <div mol-flex [align]="'center'" [justify]="'between'" [gap]="'sm'">
            <!-- The plan line waits for the server: there is no plan name to guess. -->
            @if (effectivePlan(); as planName) {
              <span [class]="cm.textSize('sm')"
                >{{ t('settings.plan', undefined, { defaultValue: 'Plan: ' })
                }}<strong>{{ planName }}</strong></span
              >
            } @else {
              <span></span>
            }
            @if (effectiveIsFree()) {
              @if (hasBuyableOffers()) {
                <button
                  mol-button
                  [variant]="'outline'"
                  [size]="'sm'"
                  (click)="showUpgrade.set(true)"
                >
                  {{ t('settings.upgrade', undefined, { defaultValue: 'Upgrade' }) }}
                </button>
              } @else if (hasUnavailablePaidTiers()) {
                <button
                  mol-button
                  [variant]="'outline'"
                  [size]="'sm'"
                  [disabled]="true"
                  data-mol-id="billing-unavailable"
                >
                  {{
                    t('settings.billing.unavailable', undefined, { defaultValue: 'Unavailable' })
                  }}
                </button>
              }
            } @else {
              <div mol-flex [align]="'center'" [gap]="'xs'">
                @if (hasBuyableOffers()) {
                  <button
                    mol-button
                    [variant]="'outline'"
                    [size]="'sm'"
                    (click)="showUpgrade.set(true)"
                    data-mol-id="billing-change-plan"
                  >
                    {{
                      hasOtherBuyableOffers()
                        ? t('settings.billing.changePlan', undefined, {
                            defaultValue: 'Change plan',
                          })
                        : t('settings.billing.renew', undefined, { defaultValue: 'Renew' })
                    }}
                  </button>
                } @else if (!effectiveAutoRenews() && hasUnavailablePaidTiers()) {
                  <button
                    mol-button
                    [variant]="'outline'"
                    [size]="'sm'"
                    [disabled]="true"
                    data-mol-id="billing-unavailable"
                  >
                    {{
                      t('settings.billing.unavailable', undefined, { defaultValue: 'Unavailable' })
                    }}
                  </button>
                }
                @if (effectiveAutoRenews()) {
                  <button
                    mol-confirm-button
                    [variant]="'outline'"
                    [size]="'sm'"
                    [onConfirm]="confirmCancel"
                    data-mol-id="billing-cancel-subscription"
                  >
                    <ng-container ngProjectAs="[slot=label]">{{
                      t('settings.billing.cancel', undefined, { defaultValue: 'Cancel' })
                    }}</ng-container
                    ><ng-container ngProjectAs="[slot=confirmLabel]">{{
                      t('settings.billing.cancelConfirm', undefined, {
                        defaultValue: 'Cancel your subscription?',
                      })
                    }}</ng-container>
                  </button>
                }
              </div>
            }
          </div>
          @if (currentTier(); as activeTier) {
            @if (activeTier.statusNote) {
              <p
                [attr.data-mol-id]="'tier-status-' + activeTier.planKey"
                [class]="cm.cn(cm.textSize('xs'), cm.textMuted)"
              >
                {{ activeTier.statusNote }}
              </p>
            }
          }
        </div>
      }
      @if (effectiveLayout() === 'cards') {
        <div [class]="cm.stack(3)" data-mol-id="tier-cards">
          @for (card of tierCardEntries(); track card.tier.planKey) {
            <article
              [attr.aria-current]="card.isCurrent ? 'true' : null"
              [attr.data-mol-id]="'tier-card-' + card.tier.planKey"
              [attr.data-current]="card.isCurrent ? 'true' : null"
              [class]="
                cm.cn(
                  cm.borderAll,
                  cm.cornerRadius('md'),
                  cm.sp('p', 3),
                  cm.stack(2),
                  card.isCurrent ? cm.borderColor('primary') : undefined
                )
              "
            >
              <div mol-flex [align]="'center'" [justify]="'between'" [gap]="'sm'">
                <div mol-flex [align]="'center'" [gap]="'xs'">
                  <h4 [class]="cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'))">
                    {{ card.tier.name }}
                  </h4>
                  @if (card.isCurrent) {
                    <span mol-badge [color]="'primary'" [size]="'sm'" data-mol-id="tier-current">
                      {{ t('settings.billing.current', undefined, { defaultValue: 'Current' }) }}
                    </span>
                  }
                </div>
                @if (card.primaryPrice?.priceLabel; as priceLabel) {
                  <span
                    [attr.data-mol-id]="'tier-price-' + card.tier.planKey"
                    [class]="cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'))"
                  >
                    {{ priceLabel }}
                  </span>
                }
              </div>
              @if (card.tier.description) {
                <p [class]="cm.cn(cm.textSize('xs'), cm.textMuted)">
                  {{ card.tier.description }}
                </p>
              }
              @if (card.features.length > 0) {
                <ul [class]="cm.stack(1)">
                  @for (feature of card.features; track feature.label) {
                    <li [attr.data-included]="feature.included ? 'true' : 'false'">
                      <span
                        [attr.aria-label]="
                          feature.included
                            ? null
                            : t(
                                'settings.billing.featureNotIncluded',
                                { feature: feature.label },
                                { defaultValue: 'Not included: {{feature}}' }
                              )
                        "
                        [class]="
                          cm.cn(cm.textSize('xs'), feature.included ? cm.textMuted : cm.textSubtle)
                        "
                        >{{ formatFeatureLabel(feature) }}</span
                      >
                    </li>
                  }
                </ul>
              }
              @if (card.tier.statusNote) {
                <p
                  [attr.data-mol-id]="'tier-status-' + card.tier.planKey"
                  [class]="cm.cn(cm.textSize('xs'), cm.textMuted)"
                >
                  {{ card.tier.statusNote }}
                </p>
              }
              @if (card.doneLabel) {
                <button
                  mol-button
                  [size]="'sm'"
                  [fullWidth]="true"
                  [disabled]="true"
                  [data-mol-id]="'tier-action-' + card.tier.planKey"
                >
                  {{ card.doneLabel }}
                </button>
              } @else if (card.canDowngrade) {
                <button
                  mol-button
                  [variant]="'outline'"
                  [size]="'sm'"
                  [fullWidth]="true"
                  (click)="cancelSubscription(card.tier)"
                  [data-mol-id]="'tier-action-' + card.tier.planKey"
                >
                  {{
                    card.tier.actionLabels?.downgrade ??
                      card.tier.actionLabel ??
                      t('settings.billing.downgrade', undefined, { defaultValue: 'Downgrade' })
                  }}
                </button>
              } @else if (card.canRenew && card.primaryPrice) {
                <button
                  mol-button
                  [size]="'sm'"
                  [fullWidth]="true"
                  [loading]="upgradeLoading() === card.loadingKey"
                  (click)="
                    startCheckout(
                      card.primaryPrice.stripePriceId ?? '',
                      card.tier,
                      card.primaryPrice
                    )
                  "
                  [data-mol-id]="'tier-action-' + card.tier.planKey"
                >
                  {{
                    card.tier.actionLabels?.renew ??
                      card.tier.actionLabel ??
                      t('settings.billing.renew', undefined, { defaultValue: 'Renew' })
                  }}
                </button>
              } @else if (card.canPurchase && card.primaryPrice) {
                <button
                  mol-button
                  [size]="'sm'"
                  [fullWidth]="true"
                  [loading]="upgradeLoading() === card.loadingKey"
                  (click)="
                    startCheckout(
                      card.primaryPrice.stripePriceId ?? '',
                      card.tier,
                      card.primaryPrice
                    )
                  "
                  [data-mol-id]="'tier-action-' + card.tier.planKey"
                >
                  {{
                    card.tier.actionLabels?.subscribe ??
                      card.tier.actionLabel ??
                      t('settings.billing.subscribe', undefined, { defaultValue: 'Subscribe' })
                  }}
                </button>
              } @else if (card.showUnavailable) {
                <button
                  mol-button
                  [variant]="'outline'"
                  [size]="'sm'"
                  [fullWidth]="true"
                  [disabled]="true"
                  [data-mol-id]="'tier-action-' + card.tier.planKey"
                >
                  {{
                    card.tier.actionLabels?.unavailable ??
                      t('settings.billing.unavailable', undefined, { defaultValue: 'Unavailable' })
                  }}
                </button>
              }
            </article>
          }
        </div>
      }
      @if (effectiveLayout() !== 'summary' && upgradeError(); as inlineUpgradeError) {
        <div mol-alert [status]="'error'" [className]="cm.sp('mt', 3)">
          {{ inlineUpgradeError }}
        </div>
      }
      @if (cancelError(); as cancelMessage) {
        <div mol-alert [status]="'error'" [className]="cm.sp('mt', 3)">{{ cancelMessage }}</div>
      }
      <div #childrenWrap [class]="cm.sp('mt', 3)"><ng-content></ng-content></div>
    </section>
    @if (effectiveLayout() === 'summary' || effectiveLayout() === 'custom') {
      <mol-modal
        [open]="showUpgrade()"
        (close)="showUpgrade.set(false)"
        [title]="
          t('settings.billing.upgradeTitle', undefined, { defaultValue: 'Upgrade your plan' })
        "
      >
        @if (upgradeError(); as checkoutError) {
          <div mol-alert [status]="'error'" [className]="cm.sp('mb', 4)">{{ checkoutError }}</div>
        }
        <ul [class]="cm.stack(3)">
          @for (offer of modalOffers(); track offer.key) {
            <li
              [class]="cm.cn(cm.sp('p', 4), cm.stack(2))"
              [attr.data-mol-id]="'tier-modal-option-' + offer.tier.planKey"
            >
              <div mol-flex [align]="'center'" [justify]="'between'" [gap]="'sm'">
                <div>
                  <div mol-flex [align]="'center'" [gap]="'xs'">
                    <p [class]="cm.fontWeight('semibold')">
                      {{ offer.tier.name }} ({{ offer.price.interval }})
                    </p>
                    @if (offer.isCurrent) {
                      <span mol-badge [color]="'primary'" [size]="'sm'" data-mol-id="tier-current">
                        {{ t('settings.billing.current', undefined, { defaultValue: 'Current' }) }}
                      </span>
                    }
                  </div>
                  <p
                    [attr.data-mol-id]="'tier-price-' + offer.tier.planKey"
                    [class]="cm.cn(cm.textSize('xs'), cm.textMuted)"
                  >
                    {{ offer.price.priceLabel }}
                  </p>
                </div>
                @if (offer.canCheckout) {
                  <button
                    mol-button
                    [size]="'sm'"
                    [loading]="upgradeLoading() === offer.priceId"
                    (click)="
                      startCheckout(offer.price.stripePriceId ?? '', offer.tier, offer.price)
                    "
                    [data-mol-id]="'tier-modal-action-' + offer.tier.planKey"
                  >
                    {{
                      offer.isCurrent
                        ? (offer.tier.actionLabels?.renew ??
                          offer.tier.actionLabel ??
                          t('settings.billing.renew', undefined, { defaultValue: 'Renew' }))
                        : (offer.tier.actionLabels?.subscribe ??
                          offer.tier.actionLabel ??
                          t('settings.billing.subscribe', undefined, {
                            defaultValue: 'Subscribe',
                          }))
                    }}
                  </button>
                } @else {
                  <button
                    mol-button
                    [variant]="'outline'"
                    [size]="'sm'"
                    [disabled]="true"
                    [data-mol-id]="'tier-modal-action-' + offer.tier.planKey"
                  >
                    {{
                      offer.tier.actionLabels?.unavailable ??
                        t('settings.billing.unavailable', undefined, {
                          defaultValue: 'Unavailable',
                        })
                    }}
                  </button>
                }
              </div>
              @if (offer.tier.description) {
                <p [class]="cm.cn(cm.textSize('xs'), cm.textMuted)">
                  {{ offer.tier.description }}
                </p>
              }
              @if (offer.features.length > 0) {
                <ul [class]="cm.stack(1)">
                  @for (feature of offer.features; track feature.label) {
                    <li [attr.data-included]="feature.included ? 'true' : 'false'">
                      <span
                        [attr.aria-label]="
                          feature.included
                            ? null
                            : t(
                                'settings.billing.featureNotIncluded',
                                { feature: feature.label },
                                { defaultValue: 'Not included: {{feature}}' }
                              )
                        "
                        [class]="
                          cm.cn(cm.textSize('xs'), feature.included ? cm.textMuted : cm.textSubtle)
                        "
                        >{{ formatFeatureLabel(feature) }}</span
                      >
                    </li>
                  }
                </ul>
              }
              @if (offer.tier.statusNote) {
                <p
                  [attr.data-mol-id]="'tier-status-' + offer.tier.planKey"
                  [class]="cm.cn(cm.textSize('xs'), cm.textMuted)"
                >
                  {{ offer.tier.statusNote }}
                </p>
              }
            </li>
          }
        </ul>
      </mol-modal>
    }`,
})
export class TiersUpgradeSection implements OnInit, OnDestroy, TiersUpgradeSectionProps {
  /**
   * How the page leaves for the checkout URL the server returns. Defaults to
   * a full-page navigation (`openUrl`); an app passes its own opener (React's
   * `redirectToCheckout` prop).
   */
  redirectToCheckout: (checkoutUrl: string) => void = openUrl
  /** Additional classes on the section root. */
  className?: string
  /** Optional `id` on the section heading, linked to `<section aria-labelledby>`. */
  headingId?: string
  /** Optional `data-mol-id` attribute applied to the root section element. */
  dataMolId?: string
  /** Visual framing: bordered rounded card (`'card'`, default) or unboxed (`'plain'`). */
  variant?: 'card' | 'plain'
  /** Render the section heading as an expand/collapse toggle. Defaults to `false`. */
  collapsible?: boolean
  /** Initial expanded state when `collapsible` is `true` and uncontrolled. Defaults to `true`. */
  defaultOpen?: boolean
  /** Controlled expanded state when `collapsible` is `true`. */
  open?: boolean
  /** Called when the user toggles a collapsible section. */
  onOpenChange?: (open: boolean) => void
  /** Optional one-line muted state summary shown under the header while collapsed. */
  summary?: string
  /** Emits whenever the user toggles a collapsible section. */
  @Output() readonly openChange = new EventEmitter<boolean>()

  /** Wrapper around projected children (applied outside `layout="custom"` when non-empty). */
  @ViewChild('childrenWrap') private childrenWrap?: ElementRef<HTMLDivElement>

  /** Forwards section toggle notifications to both callback input and Angular output. */
  protected readonly forwardOpenChange = (next: boolean): void => {
    this.onOpenChange?.(next)
    this.openChange.emit(next)
  }

  /** Resolves the collapsed summary (explicit `summary` or current plan line). */
  protected autoSummary(): string | undefined {
    if (this.summary !== undefined) return this.summary
    const plan = this.effectivePlan()
    return plan
      ? `${this.t('settings.plan', undefined, { defaultValue: 'Plan: ' })}${plan}`
      : undefined
  }

  /** Presentation layout (`'summary'`, `'cards'`, or `'custom'`). Defaults to `'summary'`. */
  layout?: TiersUpgradeLayout = 'summary'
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
  successFeedbackMs?: number = 2500

  private readonly controlledTiers = signal<readonly Tier[] | undefined>(undefined)
  private readonly controlledPlanKey = signal<string | null | undefined>(undefined)
  private readonly controlledPlanName = signal<string | null | undefined>(undefined)
  private readonly controlledIsFree = signal<boolean | undefined>(undefined)
  private readonly controlledAutoRenews = signal<boolean | undefined>(undefined)

  /** Optional caller-supplied tier list (skips fetching `/api/billing/tiers`). */
  get tiers(): readonly Tier[] | undefined {
    return this.controlledTiers()
  }

  /**
   * Sets the controlled tier list.
   * @param value - Tier list, or undefined to fetch from `/api/billing/tiers`.
   */
  set tiers(value: readonly Tier[] | undefined) {
    this.controlledTiers.set(value)
  }

  /** Optional caller-supplied current plan key (skips relying on `/api/billing/status`). */
  get currentPlanKey(): string | null | undefined {
    return this.controlledPlanKey()
  }

  /**
   * Sets the controlled current plan key.
   * @param value - Current plan key, null, or undefined to fetch from `/api/billing/status`.
   */
  set currentPlanKey(value: string | null | undefined) {
    this.controlledPlanKey.set(value)
  }

  /** Optional caller-supplied current plan display name. */
  get currentPlanName(): string | null | undefined {
    return this.controlledPlanName()
  }

  /**
   * Sets the controlled current plan display name.
   * @param value - Plan display name, null, or undefined.
   */
  set currentPlanName(value: string | null | undefined) {
    this.controlledPlanName.set(value)
  }

  /** Optional override indicating whether the current plan is free. */
  get isFree(): boolean | undefined {
    return this.controlledIsFree()
  }

  /**
   * Sets whether the current plan is free.
   * @param value - Free flag, or undefined to fetch from `/api/billing/status`.
   */
  set isFree(value: boolean | undefined) {
    this.controlledIsFree.set(value)
  }

  /** Optional override indicating whether the current paid plan auto-renews. */
  get autoRenews(): boolean | undefined {
    return this.controlledAutoRenews()
  }

  /**
   * Sets whether the current paid plan auto-renews.
   * @param value - Auto-renew flag, or undefined to read from status (defaults to true).
   */
  set autoRenews(value: boolean | undefined) {
    this.controlledAutoRenews.set(value)
  }

  /** Reactive translation, read in the injection context. */
  protected readonly i18n = useTranslation()

  /** The translation function for the template. */
  protected t = this.i18n.t

  private readonly http = useHttpClient()

  /** Fetched plan name from `/api/billing/status`. */
  private readonly fetchedPlan = signal<string | null>(null)
  /** Fetched plan key from `/api/billing/status`. */
  private readonly fetchedPlanKey = signal<string | null>(null)
  /** Fetched free-plan flag from `/api/billing/status`. */
  private readonly fetchedIsFree = signal(true)
  /** Fetched auto-renew flag from `/api/billing/status`. */
  private readonly fetchedAutoRenews = signal(true)
  /** Fetched tiers from `/api/billing/tiers`. */
  private readonly fetchedTiers = signal<Tier[]>([])

  /** Effective current plan display name. */
  protected readonly effectivePlan = computed(() => {
    const controlled = this.controlledPlanName()
    return controlled !== undefined ? controlled : this.fetchedPlan()
  })
  /** Effective current plan key. */
  protected readonly effectivePlanKey = computed(() => {
    const controlled = this.controlledPlanKey()
    return controlled !== undefined ? controlled : this.fetchedPlanKey()
  })
  /** Effective free-plan flag. */
  protected readonly effectiveIsFree = computed(() => {
    const controlled = this.controlledIsFree()
    return controlled !== undefined ? controlled : this.fetchedIsFree()
  })
  /** Effective auto-renews flag. */
  protected readonly effectiveAutoRenews = computed(() => {
    const controlled = this.controlledAutoRenews()
    return controlled !== undefined ? controlled : this.fetchedAutoRenews()
  })
  /** Effective tier list. */
  protected readonly effectiveTiers = computed<readonly Tier[]>(() => {
    const controlled = this.controlledTiers()
    return controlled !== undefined ? controlled : this.fetchedTiers()
  })

  /** Whether the upgrade modal is open. */
  protected readonly showUpgrade = signal(false)
  /** The price id (or tier key) whose checkout request is running, or null. */
  protected readonly upgradeLoading = signal<string | null>(null)
  /** The upgrade error message. */
  protected readonly upgradeError = signal('')
  /** Why the last cancel failed, shown in the section. */
  protected readonly cancelError = signal('')
  /** Transient completion label displayed briefly on a tier card action button. */
  private readonly doneBanner = signal<{ planKey: string; label: string } | null>(null)
  private doneTimer: ReturnType<typeof setTimeout> | null = null

  /** The bonded ClassMap (styling tokens resolve at render time). */
  protected readonly cm: UIClassMap = getClassMap()

  private readonly host: ElementRef<HTMLElement> = inject(ElementRef)

  private loads = 0
  private destroyed = false

  /**
   * Returns the effective layout mode (defaulting to `'summary'`).
   * @returns The active layout mode.
   */
  protected effectiveLayout(): TiersUpgradeLayout {
    return this.layout ?? 'summary'
  }

  /**
   * The active tier matching `effectivePlanKey()`, if present in `effectiveTiers()`.
   * @returns The current tier, or undefined.
   */
  protected currentTier(): Tier | undefined {
    const planKey = this.effectivePlanKey()
    return planKey !== null
      ? this.effectiveTiers().find((tier) => tier.planKey === planKey)
      : undefined
  }

  /**
   * Offers shown in the upgrade / change-plan modal:
   * - Any non-free tier the user is not currently on, AND
   * - The current paid tier when `autoRenews` is false (manual renewal).
   * @returns The modal offer entries.
   */
  protected modalOffers(): ModalOfferViewModel[] {
    const planKey = this.effectivePlanKey()
    const isFree = this.effectiveIsFree()
    const autoRenews = this.effectiveAutoRenews()
    const entries: ModalOfferViewModel[] = []
    for (const tier of this.effectiveTiers()) {
      const isCurrent = planKey !== null && tier.planKey === planKey
      const isFreeTier = tier.planKey === 'free' || (tier.prices.length === 0 && !tier.unavailable)
      if (isFreeTier) continue
      if (isCurrent && (isFree || autoRenews)) continue
      const features = normalizeTierFeatures(tier.features)
      for (const price of tier.prices) {
        const canCheckout =
          !tier.unavailable &&
          (Boolean(price.stripePriceId) ||
            (tier.unavailable === false && Boolean(this.onSelectTier)))
        const priceId = price.stripePriceId || `${tier.planKey}-${price.interval}`
        entries.push({
          key: `${tier.planKey}-${priceId}`,
          tier,
          price,
          priceId,
          isCurrent,
          canCheckout,
          features,
        })
      }
    }
    return entries
  }

  /**
   * Whether at least one offer in the modal can be checked out.
   * @returns True when a buyable offer exists.
   */
  protected hasBuyableOffers(): boolean {
    return this.modalOffers().some((offer) => offer.canCheckout)
  }

  /**
   * Whether at least one non-current offer in the modal can be checked out.
   * @returns True when switching to another plan is available.
   */
  protected hasOtherBuyableOffers(): boolean {
    return this.modalOffers().some((offer) => !offer.isCurrent && offer.canCheckout)
  }

  /**
   * Whether no offers are buyable, yet at least one applicable paid tier is marked unavailable.
   * @returns True when a disabled Unavailable summary button should render.
   */
  protected hasUnavailablePaidTiers(): boolean {
    if (this.hasBuyableOffers()) return false
    const planKey = this.effectivePlanKey()
    const isFree = this.effectiveIsFree()
    const autoRenews = this.effectiveAutoRenews()
    return this.effectiveTiers().some(
      (tier) =>
        tier.planKey !== 'free' &&
        (tier.planKey !== planKey || (!isFree && !autoRenews)) &&
        (Boolean(tier.unavailable) ||
          (tier.unavailable !== false &&
            tier.prices.length > 0 &&
            tier.prices.every((price) => !price.stripePriceId))),
    )
  }

  /**
   * Formats one normalized tier feature for display, prefixing excluded features with `− `.
   * @param feature - Normalized tier feature entry.
   * @returns Visible label text.
   */
  protected formatFeatureLabel(feature: NormalizedTierFeature): string {
    return feature.included ? feature.label : `${EXCLUDED_FEATURE_PREFIX}${feature.label}`
  }

  /**
   * Builds the per-card action/state view models for `'cards'` layout.
   * @returns Card view models matching React's `layout="cards"` rules.
   */
  protected tierCardEntries(): TierCardViewModel[] {
    const planKey = this.effectivePlanKey()
    const isFree = this.effectiveIsFree()
    const autoRenews = this.effectiveAutoRenews()
    const done = this.doneBanner()
    return this.effectiveTiers().map((tier) => {
      const isCurrent = planKey !== null && tier.planKey === planKey
      const primaryPrice = tier.prices[0]
      const isFreeTier = tier.planKey === 'free' || (tier.prices.length === 0 && !tier.unavailable)
      const hasCheckout = Boolean(
        !tier.unavailable &&
        primaryPrice &&
        (Boolean(primaryPrice.stripePriceId) ||
          (tier.unavailable === false && Boolean(this.onSelectTier))),
      )
      const canRenew = isCurrent && !isFreeTier && !autoRenews && hasCheckout
      const canDowngrade = !isCurrent && isFreeTier && !isFree
      const canPurchase = !isCurrent && !isFreeTier && hasCheckout
      const showUnavailable =
        (!isCurrent && !isFreeTier && !canPurchase) ||
        (isCurrent && !isFreeTier && !autoRenews && !canRenew)
      const loadingKey = primaryPrice?.stripePriceId || tier.planKey
      const doneLabel = done?.planKey === tier.planKey ? done.label : null
      const features = normalizeTierFeatures(tier.features)
      return {
        tier,
        isCurrent,
        primaryPrice,
        features,
        canRenew,
        canDowngrade,
        canPurchase,
        showUnavailable,
        loadingKey,
        doneLabel,
      }
    })
  }

  /** Registers DOM-ancestor context, places fragment content, and wires teardown. */
  constructor() {
    const getPlan = (): string | null => this.effectivePlan()
    const getPlanKey = (): string | null => this.effectivePlanKey()
    const getIsFree = (): boolean => this.effectiveIsFree()
    const getAutoRenews = (): boolean => this.effectiveAutoRenews()
    const getTiers = (): readonly Tier[] => this.effectiveTiers()
    const getUpgradeLoading = (): string | null => this.upgradeLoading()
    const getUpgradeError = (): string => this.upgradeError()
    const getCancelError = (): string => this.cancelError()
    const contextValue: TiersUpgradeContextValue = {
      get plan() {
        return getPlan()
      },
      get planKey() {
        return getPlanKey()
      },
      get isFree() {
        return getIsFree()
      },
      get autoRenews() {
        return getAutoRenews()
      },
      get tiers() {
        return getTiers()
      },
      get upgradeLoading() {
        return getUpgradeLoading()
      },
      get upgradeError() {
        return getUpgradeError()
      },
      get cancelError() {
        return getCancelError()
      },
      startCheckout: (stripePriceId, tier, price) => this.startCheckout(stripePriceId, tier, price),
      cancelSubscription: () => this.cancelSubscription(),
      openUpgradeModal: () => this.showUpgrade.set(true),
      closeUpgradeModal: () => this.showUpgrade.set(false),
    }
    const removeContext = provideTiersUpgradeContext(this.host.nativeElement, contextValue)

    usePlacement((hasContent) => {
      // React's fragment (the section plus the upgrade modal) renders in the
      // host's place; the host itself leaves the page.
      placeContentBefore(this.host.nativeElement, this.host.nativeElement)
      setElementPresent(this.host.nativeElement, false)
      const wrap = this.childrenWrap?.nativeElement
      if (wrap) {
        const hasChildren = hasContent(wrap)
        if (this.effectiveLayout() === 'custom') {
          placeContentBefore(wrap, wrap)
          setElementPresent(wrap, false)
        } else {
          setElementPresent(wrap, hasChildren)
        }
      }
    })
    inject(DestroyRef).onDestroy(() => {
      this.destroyed = true
      removeContext()
    })
    let firstEffectRun = true
    effect(() => {
      const needStatus = this.needsStatusFetch()
      const needTiers = this.needsTiersFetch()
      if (firstEffectRun) {
        firstEffectRun = false
        return
      }
      if (needStatus || needTiers) {
        untracked(() => this.load())
      }
    })
  }

  /** Loads uncontrolled status/tiers once inputs are bound (React's mount effect). */
  ngOnInit(): void {
    this.load()
  }

  /** Clears any pending transient feedback timer when the component is destroyed. */
  ngOnDestroy(): void {
    if (this.doneTimer !== null) {
      clearTimeout(this.doneTimer)
      this.doneTimer = null
    }
  }

  /**
   * Shows a transient done label on one tier card's action button for `successFeedbackMs`.
   * @param targetPlanKey - The tier's planKey.
   * @param label - Transient button label to show, or undefined to skip.
   */
  private flashDone(targetPlanKey: string, label: string | undefined): void {
    if (!label) return
    if (this.doneTimer !== null) clearTimeout(this.doneTimer)
    this.doneBanner.set({ planKey: targetPlanKey, label })
    this.doneTimer = setTimeout(() => {
      this.doneBanner.set(null)
      this.doneTimer = null
    }, this.successFeedbackMs ?? 2500)
  }

  /**
   * Whether the section should fetch `/api/billing/status` (no controlled plan inputs supplied).
   * @returns True when billing status is uncontrolled.
   */
  private needsStatusFetch(): boolean {
    return (
      this.controlledPlanKey() === undefined &&
      this.controlledPlanName() === undefined &&
      this.controlledIsFree() === undefined
    )
  }

  /**
   * Whether the section should fetch `/api/billing/tiers` (no controlled `tiers` input supplied).
   * @returns True when tiers are uncontrolled.
   */
  private needsTiersFetch(): boolean {
    return this.controlledTiers() === undefined
  }

  /**
   * Loads the current plan and the available tiers (React's effect): each
   * fetch resolves null on failure and the mapping keeps what the section
   * shows instead of throwing. A result that lands after unmount, or after a
   * newer load started, is dropped like React's cancelled one.
   */
  private load(): void {
    const needStatus = this.needsStatusFetch()
    const needTiers = this.needsTiersFetch()
    if (!needStatus && !needTiers) return
    const seq = ++this.loads
    void Promise.all([
      needStatus
        ? this.http
            .get<{
              planKey?: string
              name?: string
              isFree?: boolean
              autoRenews?: boolean
            }>('/api/billing/status')
            .catch((_error) => null)
        : Promise.resolve(null),
      needTiers
        ? this.http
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
        if (this.destroyed || seq !== this.loads) return
        const status = statusRes?.data ?? null
        if (status?.name) this.fetchedPlan.set(status.name)
        if (status?.planKey) this.fetchedPlanKey.set(status.planKey)
        if (typeof status?.isFree === 'boolean') this.fetchedIsFree.set(status.isFree)
        if (typeof status?.autoRenews === 'boolean') {
          this.fetchedAutoRenews.set(status.autoRenews)
        }
        const list = tiersRes?.data?.data
        if (Array.isArray(list)) {
          this.fetchedTiers.set(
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
  }

  /**
   * Starts the checkout for one price (React's `handleStartCheckout`).
   * @param stripePriceId - The price to subscribe to.
   * @param tier - Optional tier metadata for `onSelectTier`.
   * @param price - Optional price metadata for `onSelectTier`.
   */
  protected async startCheckout(
    stripePriceId: string,
    tier?: Tier,
    price?: TierPrice,
  ): Promise<void> {
    this.upgradeError.set('')
    this.upgradeLoading.set(stripePriceId || tier?.planKey || 'pending')
    try {
      if (this.onSelectTier && tier && price) {
        const result = await this.onSelectTier(tier, price)
        this.showUpgrade.set(false)
        if (result !== false) this.flashDone(tier.planKey, tier.doneLabel)
        this.load()
        return
      }
      const res = await this.http.post<{ checkoutUrl?: string; updated?: boolean }>(
        '/api/billing/checkout',
        { priceId: stripePriceId },
      )
      const data = res.data
      if (data?.checkoutUrl) {
        this.redirectToCheckout(data.checkoutUrl)
        return
      }
      if (data?.updated) {
        this.showUpgrade.set(false)
        if (tier) this.flashDone(tier.planKey, tier.doneLabel)
        this.load()
        return
      }
      this.upgradeError.set(
        this.t('settings.billing.checkoutFailed', undefined, {
          defaultValue: 'Could not start checkout.',
        }),
      )
    } catch (err) {
      this.upgradeError.set(
        serverErrorMessage(err) ??
          this.t('settings.billing.checkoutFailed', undefined, {
            defaultValue: 'Could not start checkout.',
          }),
      )
    } finally {
      this.upgradeLoading.set(null)
    }
  }

  /** Zero-argument cancel callback for the summary layout's confirm button. */
  protected readonly confirmCancel = (): Promise<void> => this.cancelSubscription()

  /**
   * Cancels the subscription (React's `handleCancelSubscription`); a failure
   * shows the server's message and keeps the plan.
   * @param targetTier - Optional card tier whose transient done label should flash on success.
   */
  protected cancelSubscription = async (targetTier?: Tier): Promise<void> => {
    this.cancelError.set('')
    try {
      let outcome: void | boolean = undefined
      if (this.onCancel) {
        outcome = await this.onCancel()
      } else {
        await this.http.post('/api/billing/cancel', {})
      }
      if (outcome !== false && targetTier) {
        this.flashDone(targetTier.planKey, targetTier.doneLabel ?? this.cancelDoneLabel)
      }
      // The server decides what the plan is now (a provider may cancel at period end).
      this.load()
    } catch (err) {
      this.cancelError.set(
        serverErrorMessage(err) ??
          this.t('settings.billing.cancelFailed', undefined, {
            defaultValue: 'Could not cancel.',
          }),
      )
    }
  }
}
