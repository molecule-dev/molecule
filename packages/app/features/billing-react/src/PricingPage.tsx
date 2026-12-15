import type { ReactNode } from 'react'

import { useAuth, useTranslation } from '@molecule/app-react'
import { type CSSProperties, getClassMap } from '@molecule/app-ui'
import { Icon } from '@molecule/app-ui-react'
import { Box, Pressable, Text } from '@molecule/app-ui-react/elements'

import { usePricingTiers, useStartCheckout } from './hooks.js'
import { billingBilledLabel, billingLimitLabel, billingLimitValue } from './labels.js'
import type { PricingTierEntry, PricingTierPrice } from './types.js'

/** Props for `<LimitsList>`. */
export interface LimitsListProps {
  /** Checklist items (`<LimitsItem>` elements or custom list items). */
  children?: ReactNode
  /** Optional extra className applied to the `<ul>` container. */
  className?: string
}

/**
 * Container for a tier's feature list. Apps use this in their
 * `renderLimits` prop with `<LimitsItem>` children to get the polished
 * stacked-checklist layout (check icon prefix, muted/primary colors,
 * spacing) that matches the rest of `<PricingPage />`.
 *
 * @example
 * ```tsx
 * <PricingPage
 *   renderLimits={(limits) => (
 *     <LimitsList>
 *       <LimitsItem>{t('pricing.blocks', { count: limits.maxBlocks })}</LimitsItem>
 *       <LimitsItem included={limits.canExport}>{t('pricing.dataExport')}</LimitsItem>
 *     </LimitsList>
 *   )}
 * />
 * ```
 */
export function LimitsList({ children, className }: LimitsListProps): React.ReactElement {
  const cm = getClassMap()
  return (
    <Box as="ul" className={cm.cn(cm.stack(3), className)} data-mol-id="pricing-limits-list">
      {children}
    </Box>
  )
}

/** Props for `<LimitsItem>`. */
export interface LimitsItemProps {
  /** Row content (typically a translated label + number). */
  children?: ReactNode
  /**
   * Whether this feature is included in the tier. When `false`, the row
   * renders with a muted line-through and a dash glyph instead of the
   * check icon. Defaults to `true`.
   */
  included?: boolean
  /** Optional extra className applied to the `<li>` element. */
  className?: string
}

/**
 * Single row in a tier's feature list — a check (or em-dash) icon
 * followed by the row label. Use inside `<LimitsList>`.
 */
export function LimitsItem({
  children,
  included = true,
  className,
}: LimitsItemProps): React.ReactElement {
  const cm = getClassMap()
  return (
    <Box
      as="li"
      className={cm.cn(
        cm.flex({ direction: 'row', align: 'start', gap: 'sm' }),
        cm.textSize('sm'),
        !included && cm.textMuted,
        className,
      )}
    >
      <Icon
        name={included ? 'check-circle' : 'minus'}
        size={18}
        aria-hidden="true"
        className={included ? cm.textPrimary : cm.textSubtle}
      />
      <Box as="span">{children}</Box>
    </Box>
  )
}

/**
 * Default "anonymous → routes to" path used when a logged-out visitor
 * clicks an upgrade CTA. Apps can override via the `unauthenticatedRedirect`
 * prop. `/login` is the convention across flagship templates.
 */
const DEFAULT_UNAUTHENTICATED_REDIRECT = '/login'

/**
 * Headline font is sourced from the app's theme via the
 * `--font-headline` CSS variable. Apps that want a serif/display
 * treatment set this variable in their `theme.css`. Apps that don't
 * set it inherit the body font (no special headline treatment), which
 * is the safe default for a generic shared component — we never bake
 * a specific font family into the shared package.
 *
 * The CSS variable fallback chain is intentionally just `inherit` so
 * the headline picks up whatever the surrounding context uses; apps
 * that want a custom stack pass `headlineFontFamily` to override
 * either with a literal string or another `var(--something)` value.
 */
const DEFAULT_HEADLINE_FONT = 'var(--font-headline, inherit)'

/** Props for `<PricingPage />`. */
export interface PricingPageProps<TLimits = unknown> {
  /**
   * Optional billing-period selector. Defaults to `'month'`. Pass `'year'`
   * to render the yearly column. The component falls back to whatever the
   * tier provides when the requested period is missing.
   */
  period?: PricingTierPrice['period']

  /**
   * Optional render function for the tier-specific limits column. Defaults
   * to a stacked checklist rendering numeric / boolean values with a green
   * check glyph. Apps with rich limit shapes can supply a custom renderer.
   */
  renderLimits?: (limits: TLimits) => React.ReactNode

  /**
   * Optional override for the page-level heading translation key.
   * Defaults to `'billing.pricing.heading'`.
   */
  headingKey?: string

  /** Optional English fallback for the heading. Defaults to `'Choose your plan'`. */
  headingDefault?: string

  /**
   * Optional sub-heading shown under the page heading. Pass `null` to
   * suppress. Defaults to a translated "Pick the plan that fits…" line.
   */
  subheadingKey?: string | null
  /** English fallback for the sub-heading. */
  subheadingDefault?: string

  /**
   * Optional className applied to the outer wrapper, useful when embedding
   * the page in an existing layout.
   */
  className?: string

  /**
   * Path the browser is sent to when an anonymous visitor clicks a paid
   * tier's upgrade CTA. Defaults to `/login`. Set to `null` to disable
   * the redirect (e.g. when the app handles the auth gate at a higher
   * level via routing guards).
   */
  unauthenticatedRedirect?: string | null

  /**
   * Optional tier key to highlight as "most popular" — receives the
   * elevated card variant, a popular-badge in the header, and a
   * primary-tone CTA. When omitted (default), the highest-priced tier
   * with a real stripePriceId for the selected period is auto-selected.
   * Pass `null` to disable highlighting entirely.
   */
  popularTierKey?: string | null

  /**
   * Optional font-family stack applied inline to the page heading,
   * tier names, and hero price. Defaults to a system-serif cascade
   * (Georgia, Iowan Old Style, …) matching the flagship-app
   * convention. Pass `null` to disable inline font and inherit from
   * the theme.
   */
  headlineFontFamily?: string | null

  /** Optional extra content rendered inside the pricing page section (e.g. FAQ or enterprise CTA). */
  children?: ReactNode
}

/**
 * Renders the public pricing page. Fetches `/api/billing/tiers` on mount
 * and lays out one card per tier with the price for the selected period
 * and a CTA that starts a Stripe Checkout session via
 * `/api/billing/checkout`. Tiers without a Stripe priceId (e.g. the free
 * tier or local-dev) render a disabled CTA so users still see the row.
 *
 * The highest-priced paid tier is highlighted as "most popular" by
 * default — the card uses the elevated variant, the header carries a
 * star badge, and its CTA renders in the primary color. Apps that want
 * a different tier in the spotlight can pass `popularTierKey` (or
 * `null` to suppress).
 *
 * @param props - Component props (see `PricingPageProps`).
 * @returns The rendered pricing page.
 */
export function PricingPage<TLimits = unknown>(
  props: PricingPageProps<TLimits>,
): React.ReactElement {
  const {
    period = 'month',
    renderLimits,
    headingKey = 'billing.pricing.heading',
    headingDefault = 'Choose your plan',
    subheadingKey = 'billing.pricing.subheading',
    subheadingDefault = 'Pick the plan that fits how you work. Upgrade or downgrade any time.',
    className,
    unauthenticatedRedirect = DEFAULT_UNAUTHENTICATED_REDIRECT,
    popularTierKey,
    headlineFontFamily = DEFAULT_HEADLINE_FONT,
    children,
  } = props
  const headlineStyle = headlineFontFamily === null ? undefined : { fontFamily: headlineFontFamily }

  const cm = getClassMap()
  const { t } = useTranslation()
  const auth = useAuth()
  const { data, loading, error } = usePricingTiers<TLimits>()
  const { start, loading: starting, error: startError } = useStartCheckout()

  if (loading) {
    return (
      <Box
        as="section"
        className={cm.cn(cm.maxW('xl'), cm.mxAuto, cm.textCenter, cm.sp('py', 16), className)}
        data-mol-id="pricing-page"
      >
        <Text as="p" className={cm.textMuted}>
          {t('billing.pricing.loading', undefined, { defaultValue: 'Loading plans…' })}
        </Text>
      </Box>
    )
  }

  if (error || !data || !Array.isArray(data.data)) {
    return (
      <Box
        as="section"
        className={cm.cn(cm.maxW('xl'), cm.mxAuto, cm.textCenter, cm.sp('py', 16), className)}
        data-mol-id="pricing-page"
      >
        <Text as="p" className={cm.formError}>
          {t('billing.pricing.error', undefined, {
            defaultValue: 'Could not load pricing. Try again later.',
          })}
        </Text>
      </Box>
    )
  }

  const rawTiers = data.data

  // Default-pick the popular tier: highest-priced paid tier that has a
  // real Stripe price id for the active period. Honors `popularTierKey`
  // override when set (string = use that key; null = disable highlight).
  const resolvedPopularKey =
    popularTierKey === null ? null : (popularTierKey ?? autoSelectPopular(rawTiers, period))

  // Move the popular tier to the visual center of the row. We keep the
  // server's order otherwise — only the highlighted tier shifts. For odd
  // tier counts this means index `Math.floor(N/2)`; for 2 tiers we leave
  // the popular one second so it still flanks the free tier on the right.
  const tiers = centerPopularTier(rawTiers, resolvedPopularKey)

  const handleUpgrade = async (priceId: string | null): Promise<void> => {
    if (!priceId) return
    const isSafeRedirectUrl = (url: string): boolean => {
      const trimmed = url.trim()
      if (!trimmed) return false
      if (trimmed.startsWith('/')) {
        return trimmed.charAt(1) !== '/' && trimmed.charAt(1) !== '\\'
      }
      return /^https?:\/\//i.test(trimmed)
    }
    // Always fire the POST so the API is the source of truth for auth and
    // entitlement gating. Short-circuiting on `auth.isAuthenticated` would
    // produce a "silent button" for anonymous visitors (no network activity,
    // no observable failure) and bypass the API's 401 contract that e2e
    // suites rely on. Redirect anonymous visitors only AFTER the POST
    // resolves (or fails), so the request is always observable.
    const response = await start(priceId)
    if (!response) {
      if (
        !auth.isAuthenticated &&
        unauthenticatedRedirect &&
        isSafeRedirectUrl(unauthenticatedRedirect) &&
        typeof window !== 'undefined'
      ) {
        window.location.assign(unauthenticatedRedirect)
      }
      return
    }
    if (typeof window === 'undefined') return
    if (response.checkoutUrl && isSafeRedirectUrl(response.checkoutUrl)) {
      window.location.assign(response.checkoutUrl)
    } else if (response.updated) {
      window.location.reload()
    }
  }

  return (
    <Box
      as="section"
      className={cm.cn(cm.maxW('6xl'), cm.mxAuto, cm.sp('px', 6), cm.sp('py', 12), className)}
      data-mol-id="pricing-page"
    >
      {/* A `<section>`, not `<header>`: the app's own top bar (the `header` slot
         most hosts pass to this page) is the page's single banner — a second
         header element here reads as a duplicated app bar. */}
      <Box as="section" className={cm.cn(cm.textCenter, cm.sp('mb', 10))}>
        <Text
          as="h1"
          className={cm.cn(cm.textSize('4xl'), cm.fontWeight('bold'), cm.sp('mb', 3))}
          webStyle={headlineStyle}
          data-mol-id="pricing-page-heading"
        >
          {t(headingKey, undefined, { defaultValue: headingDefault })}
        </Text>
        {subheadingKey !== null && (
          <Text
            as="p"
            className={cm.cn(cm.textSize('lg'), cm.textMuted, cm.maxW('2xl'), cm.mxAuto)}
            data-mol-id="pricing-page-subheading"
          >
            {t(subheadingKey, undefined, { defaultValue: subheadingDefault })}
          </Text>
        )}
      </Box>
      <Box
        as="div"
        className={cm.flex({
          direction: 'row',
          wrap: 'wrap',
          gap: 'lg',
          justify: 'center',
          align: 'stretch',
        })}
      >
        {tiers.map((tier: PricingTierEntry<TLimits>) => (
          <TierCard
            key={tier.key}
            tier={tier}
            period={period}
            cm={cm}
            t={t}
            renderLimits={renderLimits}
            onUpgrade={handleUpgrade}
            starting={starting}
            popular={tier.key === resolvedPopularKey}
            headlineStyle={headlineStyle}
          />
        ))}
      </Box>
      {startError && (
        <Text as="p" className={cm.cn(cm.formError, cm.sp('mt', 6), cm.textCenter)} role="alert">
          {t('billing.pricing.checkoutError', undefined, {
            defaultValue: 'Could not start checkout. Please try again.',
          })}
        </Text>
      )}
      <Text
        as="p"
        className={cm.cn(cm.sp('mt', 10), cm.textCenter, cm.textSize('xs'), cm.textSubtle)}
        data-mol-id="pricing-page-reassurance"
      >
        {t('billing.pricing.reassurance', undefined, {
          defaultValue: 'Cancel anytime · No credit card required to start',
        })}
      </Text>
      {children}
    </Box>
  )
}

interface TierCardProps<TLimits> {
  tier: PricingTierEntry<TLimits>
  period: PricingTierPrice['period']
  cm: ReturnType<typeof getClassMap>
  t: ReturnType<typeof useTranslation>['t']
  renderLimits?: (limits: TLimits) => React.ReactNode
  onUpgrade: (priceId: string | null) => Promise<void>
  starting: boolean
  popular: boolean
  headlineStyle: CSSProperties | undefined
}

/**
 * Renders a single pricing tier card with its price, limits, and upgrade CTA.
 */
function TierCard<TLimits>({
  tier,
  period,
  cm,
  t,
  renderLimits,
  onUpgrade,
  starting,
  popular,
  headlineStyle,
}: TierCardProps<TLimits>): React.ReactElement {
  const price = tier.prices.find((p) => p.period === period) ?? tier.prices[0]
  return (
    <Box
      as="div"
      // Outer wrapper keeps the popular tier physically larger (taller
      // + wider) than its neighbors. The "Most popular" tag sits
      // INSIDE the card at the top-right, matching the Stitch
      // reference — not floating above the top edge.
      webStyle={{
        position: 'relative',
        width: popular ? '24rem' : '19rem',
        marginTop: popular ? '-1.5rem' : 0,
        marginBottom: popular ? '-1.5rem' : 0,
      }}
    >
      <Box
        as="article"
        className={cm.cn(
          // `elevated` removes the default 1px all-sides border so the
          // popular tier's `borderTPrimary` accent shows ONLY as a top
          // edge instead of bleeding into a 4-sided primary ring.
          // Keeps the theme's `bg-surface` card color so cards still
          // contrast with the page background — `bg-white` blended
          // away on themes whose page bg is also white.
          cm.card({ variant: 'elevated' }),
          cm.flex({ direction: 'col' }),
          popular && cm.borderTPrimary,
        )}
        webStyle={{
          position: 'relative',
          height: '100%',
          // Generous internal padding matches the Stitch reference's
          // editorial whitespace — content should never crowd edges.
          padding: popular ? '3rem 2.5rem 2.5rem' : '2.5rem 2rem',
          // Strong soft shadow lifts cards off any same-colored page
          // background. Heavier on the popular tier for emphasis.
          boxShadow: popular
            ? '0 24px 48px -12px rgba(15, 23, 42, 0.18), 0 8px 16px -8px rgba(15, 23, 42, 0.08)'
            : '0 12px 24px -8px rgba(15, 23, 42, 0.10), 0 4px 8px -4px rgba(15, 23, 42, 0.06)',
        }}
        data-mol-id={`pricing-tier-${tier.key}`}
        data-popular={popular ? 'true' : undefined}
      >
        {popular && (
          <Text
            as="span"
            className={cm.cn(
              cm.uppercase,
              cm.trackingWide,
              cm.fontWeight('bold'),
              cm.textSize('xs'),
            )}
            webStyle={{
              position: 'absolute',
              top: '1rem',
              right: '1rem',
              backgroundColor: 'var(--color-accent-soft, #ffdf99)',
              color: 'var(--color-on-accent-soft, #5a4300)',
              padding: '0.25rem 0.6rem',
              borderRadius: '999px',
              lineHeight: 1.2,
              zIndex: 1,
            }}
            data-mol-id={`pricing-tier-${tier.key}-popular-badge`}
          >
            {t('billing.pricing.mostPopular', undefined, { defaultValue: 'Most popular' })}
          </Text>
        )}
        {/* Card heading, not a page banner — see the section note above. */}
        <Box as="div" className={cm.cardHeader}>
          {!popular && (
            <Text
              as="p"
              className={cm.cn(
                cm.textSize('xs'),
                cm.textSubtle,
                cm.fontWeight('semibold'),
                cm.uppercase,
                cm.trackingWide,
                cm.sp('mb', 2),
              )}
              data-mol-id={`pricing-tier-${tier.key}-eyebrow`}
            >
              {t('billing.pricing.tierEyebrow', undefined, { defaultValue: 'Tier' })}
            </Text>
          )}
          <Text
            as="h2"
            className={cm.cn(
              cm.textSize('2xl'),
              cm.italic,
              cm.fontWeight('semibold'),
              cm.sp('mb', 4),
            )}
            webStyle={headlineStyle}
          >
            {tier.name}
          </Text>
          <Text as="p">
            <Text
              as="span"
              className={cm.cn(
                cm.textSize('5xl'),
                cm.fontWeight('bold'),
                popular && cm.textPrimary,
              )}
              webStyle={headlineStyle}
            >
              {price?.price ?? '—'}
            </Text>
            {tier.perSeat && (
              <Text
                as="span"
                className={cm.cn(cm.textSize('sm'), cm.textMuted, cm.fontWeight('normal'))}
              >
                {' '}
                {t('billing.pricing.perSeat', undefined, { defaultValue: 'per seat' })}
              </Text>
            )}
          </Text>
          <Text
            as="p"
            className={cm.cn(
              cm.textSize('xs'),
              cm.textSubtle,
              cm.fontWeight('semibold'),
              cm.uppercase,
              cm.trackingWide,
              cm.sp('mt', 2),
            )}
          >
            {billingBilledLabel(price?.period ?? 'month', t)}
            {price?.savings && (
              <>
                {' · '}
                <Text as="span" className={cm.textSuccess}>
                  {price.savings.toUpperCase()}
                </Text>
              </>
            )}
          </Text>
        </Box>
        <Box as="div" className={cm.cn(cm.cardContent, cm.flex1)}>
          {renderLimits ? (
            renderLimits(tier.limits)
          ) : (
            <DefaultLimits limits={tier.limits} cm={cm} />
          )}
        </Box>
        <Box as="footer" className={cm.cardFooter}>
          <Pressable
            as="button"
            type="button"
            // A page-level CTA takes the design system's largest tier. It used
            // to hand-override height and padding inline, which silently beat
            // whatever the ClassMap resolved (AGENTS.md anti-pattern 12) and
            // made this button a different size from every other Upgrade CTA
            // in the fleet — `pricing-page-react`'s identical action included.
            className={cm.cn(
              cm.button({
                variant: popular ? 'solid' : 'outline',
                color: popular ? 'primary' : undefined,
                size: 'lg',
                fullWidth: true,
              }),
              popular && cm.gradientPrimary,
              cm.uppercase,
              cm.trackingWide,
              cm.fontWeight('semibold'),
              cm.touchTargetCompact,
            )}
            disabled={!price?.stripePriceId || starting}
            onClick={() => onUpgrade(price?.stripePriceId ?? null)}
            data-mol-id={`pricing-cta-${tier.key}`}
          >
            {price?.stripePriceId
              ? t(
                  'billing.pricing.upgradeCta',
                  { tierName: tier.name },
                  { defaultValue: 'Upgrade to {{tierName}}' },
                )
              : t('billing.pricing.currentCta', undefined, { defaultValue: 'Current plan' })}
          </Pressable>
        </Box>
      </Box>
    </Box>
  )
}

interface DefaultLimitsProps<TLimits> {
  limits: TLimits
  cm: ReturnType<typeof getClassMap>
}

/**
 * Default render for a tier's `limits` object — a stacked checklist
 * with a green check glyph per row. The row labels and the unlimited
 * sentinel go through `t()` (`billing.pricing.limit.<key>`, with the
 * humanized English as the fallback for a key the locale bond does not
 * carry); numbers and booleans render directly; objects/arrays
 * JSON-stringify. Apps with richer limit shapes should pass their own
 * `renderLimits` prop to `<PricingPage />`.
 *
 * @param props - The component props.
 * @param props.limits - Tier-specific limits to render.
 * @param props.cm - Active ClassMap instance.
 * @returns A `<ul>` of check-prefixed limit rows.
 */
function DefaultLimits<TLimits>({ limits, cm }: DefaultLimitsProps<TLimits>): React.ReactElement {
  const { t } = useTranslation()
  if (limits == null || typeof limits !== 'object') {
    return <></>
  }
  const entries = Object.entries(limits as Record<string, unknown>)
  return (
    <Box as="ul" className={cm.stack(2)}>
      {entries.map(([key, value]) => (
        <Box
          as="li"
          key={key}
          className={cm.cn(
            cm.flex({ direction: 'row', align: 'start', gap: 'sm' }),
            cm.textSize('sm'),
          )}
        >
          <Icon name="check-circle" size={16} className={cm.textSuccess} aria-hidden="true" />
          <Box as="span">
            <Text as="span" className={cm.textMuted}>
              {billingLimitLabel(key, t)}:{' '}
            </Text>
            <Text as="span" className={cm.fontWeight('medium')}>
              {billingLimitValue(value, t)}
            </Text>
          </Box>
        </Box>
      ))}
    </Box>
  )
}

/**
 * Pick the "most popular" tier when the caller hasn't specified one:
 * the highest-priced paid tier that has a real stripePriceId for the
 * active period. If nothing qualifies, returns null (no highlight).
 */
function autoSelectPopular<TLimits>(
  tiers: ReadonlyArray<PricingTierEntry<TLimits>>,
  period: PricingTierPrice['period'],
): string | null {
  let bestKey: string | null = null
  let bestCents = -1
  for (const tier of tiers) {
    const price = tier.prices.find((p) => p.period === period) ?? tier.prices[0]
    if (!price?.stripePriceId) continue
    const cents = priceToCents(price.price)
    if (cents > bestCents) {
      bestCents = cents
      bestKey = tier.key
    }
  }
  return bestKey
}

/**
 * Parses a price label string (e.g. `"$12.99/mo"`) into an integer cent value for comparison.
 */
function priceToCents(label: string | null | undefined): number {
  if (!label) return 0
  // Accept "$12", "$12.99/mo", "€12,99" — strip currency + suffix, parse the number.
  const match = label.match(/(\d+(?:[.,]\d+)?)/)
  if (!match) return 0
  return Math.round(Number(match[1].replace(',', '.')) * 100)
}

/**
 * Move the popular tier to the visual center of the row so the
 * highlighted card flanks the other tiers. Returns a new array with the
 * popular tier at `Math.floor(N/2)`; if the popular key isn't found, or
 * is already in that position, the array is returned unchanged.
 */
function centerPopularTier<TLimits>(
  tiers: ReadonlyArray<PricingTierEntry<TLimits>>,
  popularKey: string | null,
): PricingTierEntry<TLimits>[] {
  if (!popularKey || tiers.length < 3) return [...tiers]
  const targetIdx = Math.floor(tiers.length / 2)
  const currentIdx = tiers.findIndex((t) => t.key === popularKey)
  if (currentIdx === -1 || currentIdx === targetIdx) return [...tiers]
  const next = [...tiers]
  const [popular] = next.splice(currentIdx, 1)
  next.splice(targetIdx, 0, popular)
  return next
}
