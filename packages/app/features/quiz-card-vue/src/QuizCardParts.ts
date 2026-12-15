/**
 * Compound sub-components for {@link QuizCard} — Vue counterparts of
 * `@molecule/app-quiz-card-react`'s `QuizCard*` parts.
 *
 * @module
 */

import { defineComponent, h, type VNode, type VNodeChild } from 'vue'

import { getClassMap } from '@molecule/app-ui'

const resolveChildren = (
  slot: (() => VNodeChild[]) | undefined,
  prop: VNodeChild | null | undefined,
): VNodeChild[] => {
  if (slot) return slot()
  return prop !== undefined && prop !== null ? [prop] : []
}

/** Header row for progress and timer metadata above the question. */
export const QuizCardHeader = defineComponent({
  name: 'QuizCardHeader',
  props: {
    className: String,
    dataMolId: String,
    children: null,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'header',
        {
          class: cm.cn(
            cm.flex({ justify: 'between', align: 'center', gap: 'sm' }),
            props.className,
          ),
          'data-mol-id': props.dataMolId,
        },
        resolveChildren(slots.default, props.children),
      )
  },
})

/** Compact progress label (e.g. `2 / 10`) inside a quiz card header. */
export const QuizCardProgress = defineComponent({
  name: 'QuizCardProgress',
  props: {
    className: String,
    dataMolId: String,
    children: null,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'span',
        {
          class: cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'), props.className),
          'data-mol-id': props.dataMolId,
        },
        resolveChildren(slots.default, props.children),
      )
  },
})

/** Question heading inside a quiz card. */
export const QuizCardQuestion = defineComponent({
  name: 'QuizCardQuestion',
  props: {
    className: String,
    dataMolId: String,
    children: null,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'h2',
        {
          class: cm.cn(cm.textSize('lg'), cm.fontWeight('bold'), props.className),
          'data-mol-id': props.dataMolId,
        },
        resolveChildren(slots.default, props.children),
      )
  },
})

/** Stacked container for quiz answer options. */
export const QuizCardOptions = defineComponent({
  name: 'QuizCardOptions',
  props: {
    className: String,
    dataMolId: String,
    children: null,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'div',
        {
          class: cm.cn(cm.stack(2), props.className),
          'data-mol-id': props.dataMolId,
        },
        resolveChildren(slots.default, props.children),
      )
  },
})

/** Supporting explanation shown for a quiz question. */
export const QuizCardExplanation = defineComponent({
  name: 'QuizCardExplanation',
  props: {
    className: String,
    dataMolId: String,
    children: null,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'p',
        {
          class: cm.cn(cm.textSize('sm'), props.className),
          'data-mol-id': props.dataMolId,
        },
        resolveChildren(slots.default, props.children),
      )
  },
})

/** Footer row for submit/next actions or quiz metadata. */
export const QuizCardFooter = defineComponent({
  name: 'QuizCardFooter',
  props: {
    className: String,
    dataMolId: String,
    children: null,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'div',
        {
          class: cm.cn(
            cm.flex({ justify: 'between', align: 'center', gap: 'sm' }),
            props.className,
          ),
          'data-mol-id': props.dataMolId,
        },
        resolveChildren(slots.default, props.children),
      )
  },
})
