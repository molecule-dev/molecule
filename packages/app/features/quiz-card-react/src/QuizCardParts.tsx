import type { JSX, ReactNode } from 'react'

import { getClassMap } from '@molecule/app-ui'
import { Box, Text } from '@molecule/app-ui-react/elements'

/** Props for {@link QuizCardHeader}. */
export interface QuizCardHeaderProps {
  /** Content of the header row. */
  children?: ReactNode
  /** Extra classes on the header row. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link QuizCardProgress}. */
export interface QuizCardProgressProps {
  /** Content of the progress display. */
  children?: ReactNode
  /** Extra classes on the progress display. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link QuizCardQuestion}. */
export interface QuizCardQuestionProps {
  /** Content of the question heading. */
  children?: ReactNode
  /** Extra classes on the question heading. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link QuizCardOptions}. */
export interface QuizCardOptionsProps {
  /** Option elements inside the options container. */
  children?: ReactNode
  /** Extra classes on the options container. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link QuizCardExplanation}. */
export interface QuizCardExplanationProps {
  /** Content of the explanation paragraph. */
  children?: ReactNode
  /** Extra classes on the explanation paragraph. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link QuizCardFooter}. */
export interface QuizCardFooterProps {
  /** Content of the footer row. */
  children?: ReactNode
  /** Extra classes on the footer row. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/**
 * Header row for progress and timer metadata above the question.
 * @param props - Header content and styling.
 * @returns The rendered header row.
 */
export function QuizCardHeader({
  children,
  className,
  dataMolId,
}: QuizCardHeaderProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="header"
      className={cm.cn(cm.flex({ justify: 'between', align: 'center', gap: 'sm' }), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Compact progress label (e.g. `2 / 10`) inside a quiz card header.
 * @param props - Progress content and styling.
 * @returns The rendered progress span.
 */
export function QuizCardProgress({
  children,
  className,
  dataMolId,
}: QuizCardProgressProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text
      as="span"
      className={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Text>
  )
}

/**
 * Question heading inside a quiz card.
 * @param props - Question content and styling.
 * @returns The rendered question heading.
 */
export function QuizCardQuestion({
  children,
  className,
  dataMolId,
}: QuizCardQuestionProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text
      as="h2"
      className={cm.cn(cm.textSize('lg'), cm.fontWeight('bold'), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Text>
  )
}

/**
 * Stacked container for quiz answer options.
 * @param props - Option elements and styling.
 * @returns The rendered options container.
 */
export function QuizCardOptions({
  children,
  className,
  dataMolId,
}: QuizCardOptionsProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="div" className={cm.cn(cm.stack(2), className)} data-mol-id={dataMolId}>
      {children}
    </Box>
  )
}

/**
 * Supporting explanation shown for a quiz question.
 * @param props - Explanation content and styling.
 * @returns The rendered explanation paragraph.
 */
export function QuizCardExplanation({
  children,
  className,
  dataMolId,
}: QuizCardExplanationProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text as="p" className={cm.cn(cm.textSize('sm'), className)} data-mol-id={dataMolId}>
      {children}
    </Text>
  )
}

/**
 * Footer row for submit/next actions or quiz metadata.
 * @param props - Footer content and styling.
 * @returns The rendered footer row.
 */
export function QuizCardFooter({
  children,
  className,
  dataMolId,
}: QuizCardFooterProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(cm.flex({ justify: 'between', align: 'center', gap: 'sm' }), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}
