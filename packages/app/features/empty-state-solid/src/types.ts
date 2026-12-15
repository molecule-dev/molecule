/**
 * Types of the Solid empty-state and CTA-card primitives.
 *
 * @module
 */

import type { JSX } from 'solid-js'

/** Props accepted by the {@link EmptyState} component. */
export interface EmptyStateProps {
  /** Visual — typically an `<Icon>` or `<img>`. Rendered in a circular badge above the heading. */
  icon?: JSX.Element
  /** Primary heading for a general, unselected collection (optional when composing with `children`). */
  title?: JSX.Element
  /** Supporting description shown below the heading. */
  description?: JSX.Element
  /** Optional action for a general empty state. */
  action?: JSX.Element
  /** Composable children (e.g. `<EmptyStateIcon>`, `<EmptyStateTitle>`, `<EmptyStateDescription>`, `<EmptyStateActions>`). */
  children?: JSX.Element
  /** Selected views use the component's view-owned props instead. */
  view?: never
  /** Visual scale tier. Defaults to `'lg'`. */
  size?: 'sm' | 'md' | 'lg'
  /** Semantic heading level (`h2`–`h6`). Defaults to `3`. */
  headingLevel?: 2 | 3 | 4 | 5 | 6
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
  /** Override outer wrapper classes (for per-app dashed-border, background, padding, etc.). */
  className?: string
  /** Override the icon-badge wrapper classes. */
  iconWrapperClassName?: string
}

/** Props accepted by the {@link EmptyStateIcon} component. */
export interface EmptyStateIconProps {
  /** Visual scale tier matching the parent empty state. Defaults to `'lg'`. */
  size?: 'sm' | 'md' | 'lg'
  /** Icon or visual element. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link EmptyStateTitle} component. */
export interface EmptyStateTitleProps {
  /** Visual scale tier matching the parent empty state. Defaults to `'lg'`. */
  size?: 'sm' | 'md' | 'lg'
  /** Semantic heading level (`h2`–`h6`). Defaults to `3`. */
  headingLevel?: 2 | 3 | 4 | 5 | 6
  /** Heading content. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link EmptyStateDescription} component. */
export interface EmptyStateDescriptionProps {
  /** Supporting description copy. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link EmptyStateActions} component. */
export interface EmptyStateActionsProps {
  /** Action button(s) or recovery link(s). */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link CtaCard} component. */
export interface CtaCardProps {
  /** Optional small eyebrow line above the title. */
  eyebrow?: JSX.Element
  /** Primary heading (optional when composing with `children`). */
  title?: JSX.Element
  /** Supporting copy. */
  description?: JSX.Element
  /** Primary call-to-action. */
  action?: JSX.Element
  /** Optional visual / illustration rendered at the top or side. */
  media?: JSX.Element
  /** Composable children (e.g. `<CtaCardMedia>`, `<CtaCardBody>`, `<CtaCardTitle>`, `<CtaCardActions>`). */
  children?: JSX.Element
  /** `'horizontal'` renders media beside text; `'vertical'` stacks them. Defaults to `'vertical'`. */
  layout?: 'vertical' | 'horizontal'
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
  /** Override outer wrapper classes. */
  className?: string
}

/** Props accepted by the {@link CtaCardMedia} component. */
export interface CtaCardMediaProps {
  /** Visual / illustration content. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link CtaCardBody} component. */
export interface CtaCardBodyProps {
  /** Card text and action content. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link CtaCardEyebrow} component. */
export interface CtaCardEyebrowProps {
  /** Eyebrow label content. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link CtaCardTitle} component. */
export interface CtaCardTitleProps {
  /** Heading content. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link CtaCardDescription} component. */
export interface CtaCardDescriptionProps {
  /** Description copy. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link CtaCardActions} component. */
export interface CtaCardActionsProps {
  /** Call-to-action controls. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}
