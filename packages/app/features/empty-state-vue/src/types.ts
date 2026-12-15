/**
 * Types for the Vue empty-state and CTA-card primitives.
 *
 * @module
 */

import type { VNodeChild } from 'vue'

/** Props accepted by the {@link EmptyState} component. */
export interface EmptyStateProps {
  /**
   * Visual — typically an `<Icon>` or `<img>`. Rendered in a circular badge
   * above the heading. Passed as a prop or as the same-named slot.
   */
  icon?: VNodeChild
  /** Primary heading for a general, unselected collection. */
  title?: VNodeChild
  /** Supporting description shown below the heading. */
  description?: VNodeChild
  /** Optional action for a general empty state. */
  action?: VNodeChild
  /** Composable children (passed via default slot or `children` prop). */
  children?: VNodeChild
  /**
   * The selected view's translated message and required recovery element, kept
   * together so a filtered or personal list never reuses the whole
   * collection's empty message. Replaces `title`, `description` and `action`
   * when given.
   */
  view?: {
    /** The selected view's translated heading. */
    title: VNodeChild
    /** The selected view's supporting description. */
    description?: VNodeChild
    /** The selected view's recovery element — a router link or a button. */
    action: VNodeChild
  }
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
  children?: VNodeChild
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
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link EmptyStateDescription} component. */
export interface EmptyStateDescriptionProps {
  /** Supporting description copy. */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link EmptyStateActions} component. */
export interface EmptyStateActionsProps {
  /** Action button(s) or recovery link(s). */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link CtaCard} component. */
export interface CtaCardProps {
  /** Optional small eyebrow line above the title. */
  eyebrow?: VNodeChild
  /** Primary heading. */
  title?: VNodeChild
  /** Supporting copy. */
  description?: VNodeChild
  /** Primary call-to-action. */
  action?: VNodeChild
  /** Optional visual / illustration rendered at the top or side. */
  media?: VNodeChild
  /** Composable children (passed via default slot or `children` prop). */
  children?: VNodeChild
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
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link CtaCardBody} component. */
export interface CtaCardBodyProps {
  /** Card text and action content. */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link CtaCardEyebrow} component. */
export interface CtaCardEyebrowProps {
  /** Eyebrow label content. */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link CtaCardTitle} component. */
export interface CtaCardTitleProps {
  /** Heading content. */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link CtaCardDescription} component. */
export interface CtaCardDescriptionProps {
  /** Description copy. */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link CtaCardActions} component. */
export interface CtaCardActionsProps {
  /** Call-to-action controls. */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}
