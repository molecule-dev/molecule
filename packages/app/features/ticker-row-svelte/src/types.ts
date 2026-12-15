/**
 * Types for the Svelte financial ticker row.
 *
 * @module
 */

import type { Snippet } from 'svelte'

/** A node-valued prop: a Svelte snippet, or plain text/number. */
type TickerRowNode = Snippet | string | number

/** Props accepted by the {@link TickerRow} component. */
export interface TickerRowProps {
  /** Content to compose directly inside the row. */
  children?: TickerRowNode
  /** Symbol / ticker display ("BTC", "AAPL"). A snippet renders inline. */
  symbol?: TickerRowNode
  /** Full name display ("Bitcoin", "Apple Inc."). A snippet renders inline. */
  name?: TickerRowNode
  /** Optional leading icon / logo. A snippet renders inline. */
  icon?: TickerRowNode
  /** Current price (formatted string). A snippet renders inline. */
  price?: TickerRowNode
  /** Period change percentage. Used for direction + color. */
  changePct?: number
  /** Period change formatted display (defaults to `changePct` formatted). A snippet renders inline. */
  changeDisplay?: TickerRowNode
  /** Optional sparkline node (pass `<Sparkline values={...} />` from `app-sparkline-svelte`). A snippet renders inline. */
  sparkline?: TickerRowNode
  /** Optional volume / market-cap display. May hold a control; it keeps its own clicks. A snippet renders inline. */
  meta?: TickerRowNode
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
