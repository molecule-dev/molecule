/**
 * Composable sub-components for {@link NewsletterSignup}: title,
 * description, error alert, and success wrapper.
 *
 * @module
 */

import type { JSX, ReactNode } from 'react'

import { getClassMap } from '@molecule/app-ui'
import { Box, Text } from '@molecule/app-ui-react/elements'

/** Props for {@link NewsletterSignupTitle}. */
export interface NewsletterSignupTitleProps {
  /** Form heading text or nodes. */
  children?: ReactNode
  /** Extra classes on the heading. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/**
 * Form heading for {@link NewsletterSignup}.
 *
 * @param props - Component props (see {@link NewsletterSignupTitleProps}).
 * @returns The rendered heading.
 */
export function NewsletterSignupTitle({
  children,
  className,
  dataMolId,
}: NewsletterSignupTitleProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text
      as="h4"
      data-mol-id={dataMolId}
      className={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'), className)}
    >
      {children}
    </Text>
  )
}

/** Props for {@link NewsletterSignupDescription}. */
export interface NewsletterSignupDescriptionProps {
  /** Supporting copy displayed beneath the heading. */
  children?: ReactNode
  /** Extra classes on the paragraph. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/**
 * Supporting description copy for {@link NewsletterSignup}.
 *
 * @param props - Component props (see {@link NewsletterSignupDescriptionProps}).
 * @returns The rendered description paragraph.
 */
export function NewsletterSignupDescription({
  children,
  className,
  dataMolId,
}: NewsletterSignupDescriptionProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text as="p" data-mol-id={dataMolId} className={cm.cn(cm.textSize('sm'), className)}>
      {children}
    </Text>
  )
}

/** Props for {@link NewsletterSignupError}. */
export interface NewsletterSignupErrorProps {
  /** Error message content. */
  children?: ReactNode
  /** Extra classes on the error paragraph. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/**
 * Subscription error alert for {@link NewsletterSignup}.
 *
 * @param props - Component props (see {@link NewsletterSignupErrorProps}).
 * @returns The rendered error alert.
 */
export function NewsletterSignupError({
  children,
  className,
  dataMolId,
}: NewsletterSignupErrorProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text
      as="p"
      role="alert"
      data-mol-id={dataMolId}
      className={cm.cn(cm.textSize('sm'), className)}
    >
      {children}
    </Text>
  )
}

/** Props for {@link NewsletterSignupSuccess}. */
export interface NewsletterSignupSuccessProps {
  /** Success state content shown after subscription. */
  children?: ReactNode
  /** Extra classes on the success container. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/**
 * Success state container for {@link NewsletterSignup}.
 *
 * @param props - Component props (see {@link NewsletterSignupSuccessProps}).
 * @returns The rendered success wrapper.
 */
export function NewsletterSignupSuccess({
  children,
  className,
  dataMolId,
}: NewsletterSignupSuccessProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="div" data-mol-id={dataMolId} className={cm.cn(className) || undefined}>
      {children}
    </Box>
  )
}
