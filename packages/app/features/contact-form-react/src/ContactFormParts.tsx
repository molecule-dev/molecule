/**
 * Composable sub-components for {@link ContactForm}: header, title,
 * description, error alert, and success wrapper.
 *
 * @module
 */

import type { JSX, ReactNode } from 'react'

import { getClassMap } from '@molecule/app-ui'
import { Box, Text } from '@molecule/app-ui-react/elements'

/** Props for {@link ContactFormHeader}. */
export interface ContactFormHeaderProps {
  /** Header contents (e.g. title and description). */
  children?: ReactNode
  /** Extra classes on the header element. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Header region for {@link ContactForm}. */
export function ContactFormHeader({
  children,
  className,
  dataMolId,
}: ContactFormHeaderProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="header" data-mol-id={dataMolId} className={cm.cn(cm.stack(1 as const), className)}>
      {children}
    </Box>
  )
}

/** Props for {@link ContactFormTitle}. */
export interface ContactFormTitleProps {
  /** Form heading text or nodes. */
  children?: ReactNode
  /** Extra classes on the heading. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Form heading for {@link ContactForm}. */
export function ContactFormTitle({
  children,
  className,
  dataMolId,
}: ContactFormTitleProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text
      as="h3"
      data-mol-id={dataMolId}
      className={cm.cn(cm.textSize('lg'), cm.fontWeight('semibold'), className)}
    >
      {children}
    </Text>
  )
}

/** Props for {@link ContactFormDescription}. */
export interface ContactFormDescriptionProps {
  /** Supporting copy displayed beneath the heading. */
  children?: ReactNode
  /** Extra classes on the paragraph. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Supporting description copy for {@link ContactForm}. */
export function ContactFormDescription({
  children,
  className,
  dataMolId,
}: ContactFormDescriptionProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text as="p" data-mol-id={dataMolId} className={cm.cn(cm.textSize('sm'), className)}>
      {children}
    </Text>
  )
}

/** Props for {@link ContactFormError}. */
export interface ContactFormErrorProps {
  /** Error message content. */
  children?: ReactNode
  /** Extra classes on the error paragraph. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Submission error alert for {@link ContactForm}. */
export function ContactFormError({
  children,
  className,
  dataMolId,
}: ContactFormErrorProps): JSX.Element {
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

/** Props for {@link ContactFormSuccess}. */
export interface ContactFormSuccessProps {
  /** Success state content shown after submission. */
  children?: ReactNode
  /** Extra classes on the success container. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Success state container for {@link ContactForm}. */
export function ContactFormSuccess({
  children,
  className,
  dataMolId,
}: ContactFormSuccessProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="div" data-mol-id={dataMolId} className={cm.cn(className) || undefined}>
      {children}
    </Box>
  )
}
