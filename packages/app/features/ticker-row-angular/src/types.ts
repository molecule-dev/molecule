/**
 * Types of `@molecule/app-ticker-row-angular` — the Angular counterpart of
 * `@molecule/app-ticker-row-react`, same props and DOM.
 *
 * @module
 */

/**
 * Props accepted by {@link TickerRow} — the same props
 * `@molecule/app-ticker-row-react` accepts. Node props are projected content in
 * Angular (an input cannot carry a node): `symbol`, `name`, `icon`, `price`,
 * `sparkline` and `meta` are the element's `[slot=<name>]` content, with a
 * string/number input rendering as text instead. `changeDisplay` is text-only
 * (React's condition and fallback are both input-value shaped, so there is no
 * slot for it).
 */
export interface TickerRowProps {
  /** Content to compose directly inside the row. */
  children?: unknown
  /** Symbol / ticker display ("BTC", "AAPL"): text, or `[slot=symbol]` content. */
  symbol?: unknown
  /** Full name display ("Bitcoin", "Apple Inc."): text, or `[slot=name]` content. */
  name?: unknown
  /** Optional leading icon / logo: text, or `[slot=icon]` content. */
  icon?: unknown
  /** Current price (formatted): text, or `[slot=price]` content. */
  price?: unknown
  /** Period change percentage. Used for direction + color. */
  changePct?: number
  /** Period change formatted display (defaults to `changePct` formatted). Text. */
  changeDisplay?: string
  /** Optional sparkline node: text, or `[slot=sparkline]` content. */
  sparkline?: unknown
  /** Optional volume / market-cap display: text, or `[slot=meta]` content. May hold a control; it keeps its own clicks. */
  meta?: unknown
  /**
   * Click handler (React's `onClick`). While it is set the whole row is
   * clickable through a transparent native button laid over it, named by the
   * symbol (or the composed row when no symbol is given); the inner controls
   * (the `meta` slot or `<div mol-ticker-row-meta>`) sit above that button and
   * keep their own clicks. The handler runs with no arguments.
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
