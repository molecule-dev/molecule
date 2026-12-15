/**
 * Types of `@molecule/app-integration-card-solid` — the Solid counterpart of
 * `@molecule/app-integration-card-react`, same props and DOM.
 *
 * @module
 */

import type { JSX } from 'solid-js'

import type { KitMouseEvent } from '@molecule/app-ui'

/** Connection status for an integration. */
export type IntegrationStatus = 'connected' | 'disconnected' | 'pending' | 'error'

/** Props for the {@link IntegrationCard} component. */
export interface IntegrationCardProps {
  /** Additional content rendered directly inside the card. */
  children?: JSX.Element
  /** Leading icon / logo for the integration. */
  icon?: JSX.Element
  /** Integration title. */
  title?: JSX.Element
  /** Supporting description. */
  description?: JSX.Element
  /** Current connection status. Defaults to `'disconnected'`. */
  status?: IntegrationStatus
  /** Action button configuration. */
  action?: {
    /** Button label. */
    label?: JSX.Element
    /** Click handler (receives the DOM click event, as React's handler does). */
    onClick?: (event?: KitMouseEvent) => void
    /** When set, the button renders inside a plain anchor to this URL. */
    href?: string
    /** While true on the button branch, the label is replaced by an ellipsis glyph. */
    loading?: boolean
    /** Disables the action. */
    disabled?: boolean
  } | null
  /** `'card'` default, `'cta'` for premium gradient-tinted promos. */
  variant?: 'card' | 'cta'
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Integration icon or logo. */
export type IntegrationCardIconProps = Pick<
  IntegrationCardProps,
  'children' | 'className' | 'dataMolId'
>

/** Main content column. */
export type IntegrationCardBodyProps = Pick<
  IntegrationCardProps,
  'children' | 'className' | 'dataMolId'
>

/** Integration heading. */
export type IntegrationCardTitleProps = Pick<
  IntegrationCardProps,
  'children' | 'className' | 'dataMolId'
>

/** Supporting description. */
export type IntegrationCardDescriptionProps = Pick<
  IntegrationCardProps,
  'children' | 'className' | 'dataMolId'
>

/** Connection status and actions. */
export type IntegrationCardActionsProps = Pick<
  IntegrationCardProps,
  'children' | 'className' | 'dataMolId'
>
