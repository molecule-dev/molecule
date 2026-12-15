/**
 * Types of `@molecule/app-weather-card-angular` — the Angular counterpart of
 * `@molecule/app-weather-card-react`, same props and DOM.
 *
 * @module
 */

/** Severity level for a weather alert badge. */
export type WeatherAlertLevel = 'watch' | 'warning' | 'emergency'

/** A single hour's temperature measurement in the 24h sparkline trace. */
export interface WeatherTracePoint {
  hour: string
  temperature: number
}

/**
 * Props accepted by the {@link WeatherCard} component — the same props
 * `@molecule/app-weather-card-react` accepts (React names). Node props
 * (`eyebrow`, `alertLabel`, `updatedLabel`, `feelsLikeLabel`, `highLowLabel`)
 * are projected content in Angular (an input cannot carry a node), so they are
 * typed `unknown`: pass them in the host template, not as values.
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
  /** The alert badge's text, projected as `[slot=alertLabel]` content. */
  alertLabel?: unknown
  /** Pre-formatted relative time string (e.g. "5m ago"), projected as `[slot=updatedLabel]`. */
  updatedLabel?: unknown
  unit?: string
  /** "Right now" eyebrow text — defaults to empty; projected as `[slot=eyebrow]`. */
  eyebrow?: unknown
  /** 24h trace driving the area sparkline. */
  trace?: ReadonlyArray<WeatherTracePoint>
  /** Pre-formatted "Feels like {N}°" label, projected as `[slot=feelsLikeLabel]`. */
  feelsLikeLabel?: unknown
  /** Pre-formatted high/low chip label, projected as `[slot=highLowLabel]`. */
  highLowLabel?: unknown
  /** Composed weather card content, projected via default `<ng-content>`. */
  children?: unknown
  className?: string
}

/** Props accepted by {@link WeatherCardHeader}. */
export interface WeatherCardHeaderProps {
  /** Header row content, projected via default `<ng-content>`. */
  children?: unknown
  /** Extra classes on the header row. */
  className?: string
  /** Optional `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link WeatherCardEyebrow}. */
export interface WeatherCardEyebrowProps {
  /** Eyebrow label content, projected via default `<ng-content>`. */
  children?: unknown
  /** Extra classes on the eyebrow `<p>` element. */
  className?: string
  /** Optional `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link WeatherCardTitle}. */
export interface WeatherCardTitleProps {
  /** Primary location heading content, projected via default `<ng-content>`. */
  children?: unknown
  /** Extra classes on the `<h2>` element. */
  className?: string
  /** Optional `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link WeatherCardBody}. */
export interface WeatherCardBodyProps {
  /** Main temperature and conditions content, projected via default `<ng-content>`. */
  children?: unknown
  /** Extra classes on the body row. */
  className?: string
  /** Optional `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link WeatherCardMeta}. */
export interface WeatherCardMetaProps {
  /** Metadata chips and secondary details, projected via default `<ng-content>`. */
  children?: unknown
  /** Extra classes on the meta row. */
  className?: string
  /** Optional `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link WeatherCardFooter}. */
export interface WeatherCardFooterProps {
  /** Footer content, projected via default `<ng-content>`. */
  children?: unknown
  /** Extra classes on the footer container. */
  className?: string
  /** Optional `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}
