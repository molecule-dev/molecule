import type { ReactElement, ReactNode } from 'react'
import { useId } from 'react'

import { useLocale, useTranslation } from '@molecule/app-react'
import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { Box, Pressable, Text } from '@molecule/app-ui-react/elements'

/** Props for the {@link TickerRow} component. */
export interface TickerRowProps {
  /** Content to compose directly inside the row. */
  children?: ReactNode
  /** Symbol / ticker display ("BTC", "AAPL"). */
  symbol?: ReactNode
  /** Full name display ("Bitcoin", "Apple Inc."). */
  name?: ReactNode
  /** Optional leading icon / logo. */
  icon?: ReactNode
  /** Current price (formatted string). */
  price?: ReactNode
  /** Period change percentage. Used for direction + color. */
  changePct?: number
  /** Period change formatted display (defaults to `changePct` formatted). */
  changeDisplay?: ReactNode
  /** Optional sparkline node (pass `<Sparkline values={...} />` from `app-sparkline-react`). */
  sparkline?: ReactNode
  /** Optional volume / market-cap display. May hold a control; it keeps its own clicks. */
  meta?: ReactNode
  /**
   * Click handler. While it is set the whole row is clickable through a
   * transparent native button laid over it, named by the symbol (or the
   * composed row when no symbol is given); the inner controls (the `meta`
   * slot or `<TickerRowMeta>`) sit above that button and keep their own
   * clicks.
   */
  onClick?: () => void
  /** Extra classes. */
  className?: string
}

/** Content and attributes shared by all ticker row regions. */
export interface TickerRowRegionProps extends Pick<TickerRowProps, 'children' | 'className'> {
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link TickerRowIcon}. */
export type TickerRowIconProps = TickerRowRegionProps

/** Props for {@link TickerRowBody}. */
export type TickerRowBodyProps = TickerRowRegionProps

/** Props for {@link TickerRowSymbol}. */
export type TickerRowSymbolProps = TickerRowRegionProps

/** Props for {@link TickerRowName}. */
export type TickerRowNameProps = TickerRowRegionProps

/** Props for {@link TickerRowSparkline}. */
export type TickerRowSparklineProps = TickerRowRegionProps

/** Props for {@link TickerRowQuote}. */
export type TickerRowQuoteProps = TickerRowRegionProps

/** Props for {@link TickerRowPrice}. */
export type TickerRowPriceProps = TickerRowRegionProps

/** Props for {@link TickerRowChange}. */
export type TickerRowChangeProps = TickerRowRegionProps

/** Props for {@link TickerRowMeta}. */
export type TickerRowMetaProps = TickerRowRegionProps

/**
 * Leading icon or logo region of a ticker row.
 * @param props - Content and attributes for the region.
 * @returns The rendered region.
 */
export function TickerRowIcon({
  children,
  className,
  dataMolId,
}: TickerRowIconProps): ReactElement {
  const cm = getClassMap()
  return (
    <Box as="div" className={cm.cn(cm.shrink0, className)} data-mol-id={dataMolId}>
      {children}
    </Box>
  )
}

/**
 * Flexible column holding the ticker symbol and full name.
 * @param props - Content and attributes for the region.
 * @returns The rendered region.
 */
export function TickerRowBody({
  children,
  className,
  dataMolId,
}: TickerRowBodyProps): ReactElement {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(cm.flex1, cm.stack(0 as const), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Bold ticker symbol text inside {@link TickerRowBody}.
 * @param props - Content and attributes for the region.
 * @returns The rendered region.
 */
export function TickerRowSymbol({
  children,
  className,
  dataMolId,
}: TickerRowSymbolProps): ReactElement {
  const cm = getClassMap()
  return (
    <Box
      as="span"
      className={cm.cn(cm.textSize('sm'), cm.fontWeight('bold'), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Secondary asset name text inside {@link TickerRowBody}.
 * @param props - Content and attributes for the region.
 * @returns The rendered region.
 */
export function TickerRowName({
  children,
  className,
  dataMolId,
}: TickerRowNameProps): ReactElement {
  const cm = getClassMap()
  return (
    <Box as="span" className={cm.cn(cm.textSize('xs'), className)} data-mol-id={dataMolId}>
      {children}
    </Box>
  )
}

/**
 * Non-shrinking container for a sparkline chart.
 * @param props - Content and attributes for the region.
 * @returns The rendered region.
 */
export function TickerRowSparkline({
  children,
  className,
  dataMolId,
}: TickerRowSparklineProps): ReactElement {
  const cm = getClassMap()
  return (
    <Box as="div" className={cm.cn(cm.shrink0, className)} data-mol-id={dataMolId}>
      {children}
    </Box>
  )
}

/**
 * Centered stack holding the price and change indicator.
 * @param props - Content and attributes for the region.
 * @returns The rendered region.
 */
export function TickerRowQuote({
  children,
  className,
  dataMolId,
}: TickerRowQuoteProps): ReactElement {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(cm.textCenter, cm.stack(0 as const), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Current price readout inside {@link TickerRowQuote}.
 * @param props - Content and attributes for the region.
 * @returns The rendered region.
 */
export function TickerRowPrice({
  children,
  className,
  dataMolId,
}: TickerRowPriceProps): ReactElement {
  const cm = getClassMap()
  return (
    <Box
      as="span"
      className={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Period change indicator inside {@link TickerRowQuote}.
 * @param props - Content and attributes for the region.
 * @returns The rendered region.
 */
export function TickerRowChange({
  children,
  className,
  dataMolId,
}: TickerRowChangeProps): ReactElement {
  const cm = getClassMap()
  return (
    <Box
      as="span"
      className={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Trailing metadata or action region raised above the row's open button.
 * @param props - Content and attributes for the region.
 * @returns The rendered region.
 */
export function TickerRowMeta({
  children,
  className,
  dataMolId,
}: TickerRowMetaProps): ReactElement {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(cm.textSize('xs'), cm.shrink0, cm.position('relative'), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Financial ticker row — symbol + price + change% + optional sparkline.
 * Use for crypto trackers, stock watchlists, market dashboards.
 * @param props - Component props (see {@link TickerRowProps}).
 */
export function TickerRow({
  children,
  symbol,
  name,
  icon: iconProp,
  price,
  changePct,
  changeDisplay,
  sparkline: sparklineProp,
  meta: metaProp,
  onClick,
  className,
}: TickerRowProps): ReactElement {
  const icon = slot(iconProp)
  const sparkline = slot(sparklineProp)
  const meta = slot(metaProp)
  const cm = getClassMap()
  const { t } = useTranslation()
  // Re-renders on a locale switch, so the formatted percentage follows it.
  const locale = useLocale()
  /** The id that names the open button (React's `useId`), on the symbol. */
  const nameId = useId()
  const hasChangePct = changePct !== undefined && Number.isFinite(changePct)
  const hasChildren = slot(children) != null
  const hasIdentity = slot(symbol) != null || slot(name) != null
  const showIdentity = !hasChildren || hasIdentity
  const showPricing =
    !hasChildren || slot(price) != null || changeDisplay !== undefined || hasChangePct
  const contentId = onClick && hasChildren && !hasIdentity ? `${nameId}-content` : undefined
  const positive = hasChangePct && changePct > 0
  const negative = hasChangePct && changePct < 0
  const colorClass = positive ? cm.textSuccess : negative ? cm.textError : undefined
  const arrow = positive ? '▲' : negative ? '▼' : '–'
  const directionLabel = positive
    ? t('tickerRow.change.up', {}, { defaultValue: 'Up' })
    : negative
      ? t('tickerRow.change.down', {}, { defaultValue: 'Down' })
      : t('tickerRow.change.flat', {}, { defaultValue: 'Unchanged' })
  const formattedChange = hasChangePct
    ? new Intl.NumberFormat(locale, {
        style: 'percent',
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }).format(changePct / 100)
    : ''
  return (
    <Box
      as="div"
      id={contentId}
      className={cm.cn(
        cm.flex({ align: 'center', gap: 'sm' }),
        cm.sp('py', 2),
        onClick ? cm.position('relative') : undefined,
        className,
      )}
    >
      {onClick && (
        <Pressable
          as="button"
          type="button"
          aria-labelledby={contentId ?? nameId}
          data-mol-id="ticker-row-open"
          onClick={() => onClick()}
          /* mol-bespoke-button: the whole row is the hit area, not a CTA — an empty,
             transparent button over the row; the inline background/border/padding are
             native resets. */
          className={cm.cn(cm.position('absolute'), cm.inset0, cm.cursorPointer)}
          style={{ padding: 0 }}
          webStyle={{ background: 'transparent', border: 'none' }}
        />
      )}
      {icon && (
        <Box as="div" className={cm.shrink0}>
          {icon}
        </Box>
      )}
      {showIdentity && (
        <Box as="div" className={cm.cn(cm.flex1, cm.stack(0 as const))}>
          <Box
            as="span"
            id={onClick ? nameId : undefined}
            className={cm.cn(cm.textSize('sm'), cm.fontWeight('bold'))}
          >
            {symbol}
          </Box>
          {name && (
            <Box as="span" className={cm.textSize('xs')}>
              {name}
            </Box>
          )}
        </Box>
      )}
      {sparkline && (
        <Box as="div" className={cm.shrink0}>
          {sparkline}
        </Box>
      )}
      {showPricing && (
        <Box as="div" className={cm.cn(cm.textCenter, cm.stack(0 as const))}>
          <Box as="span" className={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'))}>
            {price}
          </Box>
          {(changeDisplay !== undefined || hasChangePct) && (
            <Box
              as="span"
              className={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'), colorClass)}
            >
              <Text as="span" aria-hidden="true">
                {arrow}
              </Text>
              <Text as="span" className={cm.cn(cm.srOnly)}>
                {directionLabel}
              </Text>{' '}
              {changeDisplay ?? formattedChange}
            </Box>
          )}
        </Box>
      )}
      {meta && (
        // Raised above the open button in its positioned wrapper while the row
        // is clickable, so a click on its content lands here and keeps its own
        // clicks.
        <Box
          as="div"
          className={cm.cn(
            cm.textSize('xs'),
            cm.shrink0,
            onClick ? cm.position('relative') : undefined,
          )}
        >
          {meta}
        </Box>
      )}
      {children}
    </Box>
  )
}
