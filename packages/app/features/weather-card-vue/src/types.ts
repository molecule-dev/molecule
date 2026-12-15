/**
 * Types of `@molecule/app-weather-card-vue` — the Vue counterpart of
 * `@molecule/app-weather-card-react`, same props and DOM.
 *
 * @module
 */

import type { VNodeChild } from 'vue'

/** Severity level for a weather alert badge. */
export type WeatherAlertLevel = 'watch' | 'warning' | 'emergency'

/** A single hour's temperature measurement in the 24h sparkline trace. */
export interface WeatherTracePoint {
  hour: string
  temperature: number
}

/**
 * Props accepted by the {@link WeatherCard} component — the same props
 * `@molecule/app-weather-card-react` accepts (React names). Node-valued props
 * (`eyebrow`, `alertLabel`, `updatedLabel`, `feelsLikeLabel`, `highLowLabel`)
 * may arrive as a prop or as the same-named slot.
 */
export interface WeatherCardProps {
  /** Location display name. Optional when composing custom `children`. */
  locationName?: string
  region?: string | null
  /** Current temperature, rendered rounded. Optional when composing custom `children`. */
  temperature?: number
  /** Currently INERT — nothing renders it; pass `feelsLikeLabel` instead. */
  feelsLike?: number | null
  /** Currently INERT — nothing renders it; pass `highLowLabel` instead. */
  high?: number | null
  /** Currently INERT — nothing renders it; pass `highLowLabel` instead. */
  low?: number | null
  condition?: string | null
  /** material-symbols icon name. */
  conditionIcon?: string
  alertLevel?: WeatherAlertLevel | null
  alertLabel?: VNodeChild
  /** Pre-formatted relative time string (e.g. "5m ago"). */
  updatedLabel?: VNodeChild
  unit?: string
  /** "Right now" eyebrow text — defaults to empty. */
  eyebrow?: VNodeChild
  /** 24h trace driving the area sparkline. */
  trace?: ReadonlyArray<WeatherTracePoint>
  /** Pre-formatted "Feels like {N}°" label. */
  feelsLikeLabel?: VNodeChild
  /** Pre-formatted high/low chip label. */
  highLowLabel?: VNodeChild
  /** Composed weather card content. */
  children?: VNodeChild
  className?: string
}

/** Props accepted by {@link WeatherCardHeader}. */
export interface WeatherCardHeaderProps {
  /** Header row content (location, eyebrow, alert badge). */
  children?: VNodeChild
  /** Extra classes on the header row. */
  className?: string
  /** Optional `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link WeatherCardEyebrow}. */
export interface WeatherCardEyebrowProps {
  /** Eyebrow label content. */
  children?: VNodeChild
  /** Extra classes on the eyebrow `<p>` element. */
  className?: string
  /** Optional `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link WeatherCardTitle}. */
export interface WeatherCardTitleProps {
  /** Primary location heading content. */
  children?: VNodeChild
  /** Extra classes on the `<h2>` element. */
  className?: string
  /** Optional `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link WeatherCardBody}. */
export interface WeatherCardBodyProps {
  /** Main temperature and conditions content. */
  children?: VNodeChild
  /** Extra classes on the body row. */
  className?: string
  /** Optional `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link WeatherCardMeta}. */
export interface WeatherCardMetaProps {
  /** Metadata chips and secondary details (feels-like, high/low, updated). */
  children?: VNodeChild
  /** Extra classes on the meta row. */
  className?: string
  /** Optional `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link WeatherCardFooter}. */
export interface WeatherCardFooterProps {
  /** Footer content (sparkline, forecast strip, or custom actions). */
  children?: VNodeChild
  /** Extra classes on the footer container. */
  className?: string
  /** Optional `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}
