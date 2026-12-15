import type { Component } from 'solid-js'

import { getClassMap } from '@molecule/app-ui'

import type {
  QuizCardExplanationProps,
  QuizCardFooterProps,
  QuizCardHeaderProps,
  QuizCardOptionsProps,
  QuizCardProgressProps,
  QuizCardQuestionProps,
} from './types.js'

/** Header row for progress and timer metadata above the question. */
export const QuizCardHeader: Component<QuizCardHeaderProps> = (props) => {
  const cm = getClassMap()
  return (
    <header
      class={cm.cn(cm.flex({ justify: 'between', align: 'center', gap: 'sm' }), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </header>
  )
}

/** Compact progress label (e.g. `2 / 10`) inside a quiz card header. */
export const QuizCardProgress: Component<QuizCardProgressProps> = (props) => {
  const cm = getClassMap()
  return (
    <span
      class={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </span>
  )
}

/** Question heading inside a quiz card. */
export const QuizCardQuestion: Component<QuizCardQuestionProps> = (props) => {
  const cm = getClassMap()
  return (
    <h2
      class={cm.cn(cm.textSize('lg'), cm.fontWeight('bold'), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </h2>
  )
}

/** Stacked container for quiz answer options. */
export const QuizCardOptions: Component<QuizCardOptionsProps> = (props) => {
  const cm = getClassMap()
  return (
    <div class={cm.cn(cm.stack(2), props.className)} data-mol-id={props.dataMolId}>
      {props.children}
    </div>
  )
}

/** Supporting explanation shown for a quiz question. */
export const QuizCardExplanation: Component<QuizCardExplanationProps> = (props) => {
  const cm = getClassMap()
  return (
    <p class={cm.cn(cm.textSize('sm'), props.className)} data-mol-id={props.dataMolId}>
      {props.children}
    </p>
  )
}

/** Footer row for submit/next actions or quiz metadata. */
export const QuizCardFooter: Component<QuizCardFooterProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      class={cm.cn(cm.flex({ justify: 'between', align: 'center', gap: 'sm' }), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </div>
  )
}
