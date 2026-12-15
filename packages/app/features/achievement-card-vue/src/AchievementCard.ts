/**
 * Vue badge / achievement unlock card — the Vue counterpart of
 * `@molecule/app-achievement-card-react`'s `AchievementCard`: same props (React
 * names), same ClassMap tokens and the same DOM for the same input.
 *
 * @module
 */

import { defineComponent, h, type PropType, type VNode, type VNodeChild } from 'vue'

import { getClassMap } from '@molecule/app-ui'
import { Card } from '@molecule/app-ui-vue'
import { toChildArray, useTranslation } from '@molecule/app-vue'

import type { AchievementCardProps } from './types.js'

/**
 * Resolves a node-valued prop that may also arrive as a same-named slot: the
 * slot wins, and an absent pair contributes nothing.
 *
 * @param slot - The slot render function, when the caller passed the slot.
 * @param prop - The prop value, when the caller passed the prop.
 * @returns The children to render.
 */
const slotOrProp = (
  slot: (() => VNodeChild[]) | undefined,
  prop: VNodeChild | null | undefined,
): VNodeChild[] => {
  if (slot) return slot()
  return prop != null ? [prop] : []
}

/**
 * Whether React would render a node prop: `tier && …` renders nothing for
 * `null`, `undefined`, `false`, the empty string and an empty slot result.
 *
 * @param nodes - The resolved child nodes.
 * @returns True when the region renders.
 */
const renders = (nodes: VNodeChild[]): boolean => toChildArray(nodes).length > 0

/**
 * Icon / illustration container for a composed {@link AchievementCard}.
 *
 * @param props - Component props (see {@link AchievementCardIconProps}).
 * @returns The icon container component.
 */
export const AchievementCardIcon = defineComponent({
  name: 'AchievementCardIcon',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode => {
      const defaultChildren = slots.default
        ? slots.default()
        : props.children !== undefined && props.children !== null
          ? [props.children]
          : []
      return h(
        'div',
        {
          class: cm.cn(cm.shrink0, props.className),
          style: { fontSize: '36px' },
          'data-mol-id': props.dataMolId,
        },
        defaultChildren,
      )
    }
  },
})

/**
 * Content column for a composed {@link AchievementCard}.
 *
 * @param props - Component props (see {@link AchievementCardBodyProps}).
 * @returns The body column component.
 */
export const AchievementCardBody = defineComponent({
  name: 'AchievementCardBody',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode => {
      const defaultChildren = slots.default
        ? slots.default()
        : props.children !== undefined && props.children !== null
          ? [props.children]
          : []
      return h(
        'div',
        {
          class: cm.cn(cm.flex1, cm.stack(1), props.className),
          'data-mol-id': props.dataMolId,
        },
        defaultChildren,
      )
    }
  },
})

/**
 * Header row holding the title and tier in a composed {@link AchievementCard}.
 *
 * @param props - Component props (see {@link AchievementCardHeaderProps}).
 * @returns The header row component.
 */
export const AchievementCardHeader = defineComponent({
  name: 'AchievementCardHeader',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode => {
      const defaultChildren = slots.default
        ? slots.default()
        : props.children !== undefined && props.children !== null
          ? [props.children]
          : []
      return h(
        'header',
        {
          class: cm.cn(cm.flex({ align: 'baseline', gap: 'sm' }), props.className),
          'data-mol-id': props.dataMolId,
        },
        defaultChildren,
      )
    }
  },
})

/**
 * Title heading (`<h3>`) for a composed {@link AchievementCard}.
 *
 * @param props - Component props (see {@link AchievementCardTitleProps}).
 * @returns The title component.
 */
export const AchievementCardTitle = defineComponent({
  name: 'AchievementCardTitle',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode => {
      const defaultChildren = slots.default
        ? slots.default()
        : props.children !== undefined && props.children !== null
          ? [props.children]
          : []
      return h(
        'h3',
        {
          class: cm.cn(cm.textSize('base'), cm.fontWeight('bold'), props.className),
          'data-mol-id': props.dataMolId,
        },
        defaultChildren,
      )
    }
  },
})

/**
 * Tier / rarity label for a composed {@link AchievementCard}.
 *
 * @param props - Component props (see {@link AchievementCardTierProps}).
 * @returns The tier component.
 */
export const AchievementCardTier = defineComponent({
  name: 'AchievementCardTier',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode => {
      const defaultChildren = slots.default
        ? slots.default()
        : props.children !== undefined && props.children !== null
          ? [props.children]
          : []
      return h(
        'span',
        {
          class: cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'), props.className),
          'data-mol-id': props.dataMolId,
        },
        defaultChildren,
      )
    }
  },
})

/**
 * Description paragraph for a composed {@link AchievementCard}.
 *
 * @param props - Component props (see {@link AchievementCardDescriptionProps}).
 * @returns The description component.
 */
export const AchievementCardDescription = defineComponent({
  name: 'AchievementCardDescription',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode => {
      const defaultChildren = slots.default
        ? slots.default()
        : props.children !== undefined && props.children !== null
          ? [props.children]
          : []
      return h(
        'p',
        {
          class: cm.cn(cm.textSize('sm'), props.className),
          'data-mol-id': props.dataMolId,
        },
        defaultChildren,
      )
    }
  },
})

/**
 * Status / earned-at line for a composed {@link AchievementCard}.
 *
 * @param props - Component props (see {@link AchievementCardStatusProps}).
 * @returns The status component.
 */
export const AchievementCardStatus = defineComponent({
  name: 'AchievementCardStatus',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode => {
      const defaultChildren = slots.default
        ? slots.default()
        : props.children !== undefined && props.children !== null
          ? [props.children]
          : []
      return h(
        'span',
        {
          class: cm.cn(cm.textSize('xs'), props.className),
          'data-mol-id': props.dataMolId,
        },
        defaultChildren,
      )
    }
  },
})

/**
 * Badge / achievement unlock card — icon + name + description + earned state.
 * Locked achievements render greyed-out. Compose freely with `children` and the
 * `AchievementCard*` sub-components, or pass legacy props.
 *
 * @param props - Component props (see {@link AchievementCardProps}).
 * @returns The achievement card component.
 */
export const AchievementCard = defineComponent({
  name: 'AchievementCard',
  props: {
    name: null,
    description: null,
    icon: null,
    earned: { type: Boolean, default: false },
    earnedAt: null,
    earnedLabel: String,
    lockedLabel: String,
    progress: { type: Object as PropType<AchievementCardProps['progress']> },
    tier: null,
    children: null,
    className: String,
  },
  setup(props, { slots }) {
    const { t } = useTranslation()
    const cm = getClassMap()

    return (): VNode => {
      const earnedText =
        props.earnedLabel ?? t('achievementCard.earned', undefined, { defaultValue: 'Earned' })
      const lockedText =
        props.lockedLabel ?? t('achievementCard.locked', undefined, { defaultValue: 'Locked' })
      const iconNodes = slotOrProp(slots.icon, props.icon)
      const nameNodes = slotOrProp(slots.name, props.name)
      const tierNodes = slotOrProp(slots.tier, props.tier)
      const descriptionNodes = slotOrProp(slots.description, props.description)
      const earnedAtNodes = slotOrProp(slots.earnedAt, props.earnedAt)
      const defaultChildren = slots.default
        ? slots.default()
        : props.children !== undefined && props.children !== null
          ? [props.children]
          : []
      const hasLegacy =
        renders(iconNodes) ||
        renders(nameNodes) ||
        renders(tierNodes) ||
        renders(descriptionNodes) ||
        renders(earnedAtNodes) ||
        props.progress !== undefined ||
        props.earnedLabel !== undefined ||
        props.lockedLabel !== undefined
      const progress = props.progress
      const progressWidth = progress
        ? `${Math.min(100, (progress.value / progress.max) * 100)}%`
        : undefined

      const status = props.earned
        ? renders(earnedAtNodes)
          ? h('span', { class: cm.textSize('xs') }, [earnedText, ' ', ...earnedAtNodes])
          : null
        : progress
          ? h('div', { class: cm.cn(cm.progress(), cm.progressHeight('sm')) }, [
              h('div', {
                class: cm.cn(cm.progressBar(), cm.progressColor('primary')),
                style: { width: progressWidth },
              }),
            ])
          : h('span', { class: cm.cn(cm.textSize('xs'), cm.fontWeight('semibold')) }, [lockedText])

      return h(
        Card,
        {
          className: props.className,
          // React's `{ opacity: 0.5, filter: 'grayscale(0.6)' }`, written as a
          // CSS string: Vue auto-prefixes a `filter` object key to
          // `-webkit-filter`, which React never writes.
          style: !props.earned ? 'filter: grayscale(0.6); opacity: 0.5' : undefined,
        },
        {
          default: () => [
            ...(hasLegacy
              ? [
                  h('div', { class: cm.flex({ align: 'start', gap: 'md' }) }, [
                    h('div', { class: cm.shrink0, style: { fontSize: '36px' } }, iconNodes),
                    h('div', { class: cm.cn(cm.flex1, cm.stack(1)) }, [
                      h('header', { class: cm.flex({ align: 'baseline', gap: 'sm' }) }, [
                        h(
                          'h3',
                          { class: cm.cn(cm.textSize('base'), cm.fontWeight('bold')) },
                          nameNodes,
                        ),
                        ...(renders(tierNodes)
                          ? [
                              h(
                                'span',
                                { class: cm.cn(cm.textSize('xs'), cm.fontWeight('semibold')) },
                                tierNodes,
                              ),
                            ]
                          : []),
                      ]),
                      ...(renders(descriptionNodes)
                        ? [h('p', { class: cm.textSize('sm') }, descriptionNodes)]
                        : []),
                      status,
                    ]),
                  ]),
                ]
              : []),
            ...defaultChildren,
          ],
        },
      )
    }
  },
})
