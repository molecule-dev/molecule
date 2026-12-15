/**
 * Types for the Solid financial ticker row.
 *
 * @module
 */

import type { JSX } from 'solid-js'

/** Props accepted by the {@link TickerRow} component. */
export interface TickerRowProps {
  /** Content to compose directly inside the row. */
  children?: JSX.Element
  /** Symbol / ticker display ("BTC", "AAPL"). */
  symbol?: JSX.Element
  /** Full name display ("Bitcoin", "Apple Inc."). */
  name?: JSX.Element
  /** Optional leading icon / logo. */
  icon?: JSX.Element
  /** Current price (formatted string). */
  price?: JSX.Element
  /** Period change percentage. Used for direction + color. */
  changePct?: number
  /** Period change formatted display (defaults to `changePct` formatted). */
  changeDisplay?: JSX.Element
  /** Optional sparkline node (pass `<Sparkline values={...} />` from `app-sparkline-solid`). */
  sparkline?: JSX.Element
  /** Optional volume / market-cap display. May hold a control; it keeps its own clicks. */
  meta?: JSX.Element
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
