/**
 * Compound sub-components for {@link ShareLinkCard}.
 *
 * @module
 */

import { defineComponent, h, type VNode, type VNodeChild } from 'vue'

import { getClassMap } from '@molecule/app-ui'
import { toChildArray } from '@molecule/app-vue'

/**
 * Renders a share-link card region's content on its styled root.
 *
 * @param tag - The root element tag.
 * @param className - The merged classes.
 * @param dataMolId - Optional `data-mol-id` attribute.
 * @param children - The region's content.
 * @returns The rendered region VNode.
 */
function renderRegion(
  tag: 'header' | 'h3' | 'p' | 'div',
  className: string,
  dataMolId: string | undefined,
  children: VNodeChild,
): VNode {
  return h(tag, { class: className, 'data-mol-id': dataMolId }, toChildArray(children))
}

/** Header container for {@link ShareLinkCard} title and description. */
export const ShareLinkCardHeader = defineComponent({
  name: 'ShareLinkCardHeader',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      renderRegion(
        'header',
        cm.cn(cm.stack(1 as const), props.className),
        props.dataMolId,
        slots.default ? slots.default() : props.children,
      )
  },
})

/** Heading for {@link ShareLinkCard}. */
export const ShareLinkCardTitle = defineComponent({
  name: 'ShareLinkCardTitle',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      renderRegion(
        'h3',
        cm.cn(cm.textSize('base'), cm.fontWeight('semibold'), props.className),
        props.dataMolId,
        slots.default ? slots.default() : props.children,
      )
  },
})

/** Supporting description text for {@link ShareLinkCard}. */
export const ShareLinkCardDescription = defineComponent({
  name: 'ShareLinkCardDescription',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      renderRegion(
        'p',
        cm.cn(cm.textSize('sm'), props.className),
        props.dataMolId,
        slots.default ? slots.default() : props.children,
      )
  },
})

/** Centered container for a QR code inside {@link ShareLinkCard}. */
export const ShareLinkCardQr = defineComponent({
  name: 'ShareLinkCardQr',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      renderRegion(
        'div',
        cm.cn(cm.flex({ align: 'center', justify: 'center' }), cm.sp('py', 2), props.className),
        props.dataMolId,
        slots.default ? slots.default() : props.children,
      )
  },
})

/** Footer row for {@link ShareLinkCard} controls or secondary actions. */
export const ShareLinkCardFooter = defineComponent({
  name: 'ShareLinkCardFooter',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      renderRegion(
        'div',
        cm.cn(cm.flex({ align: 'center', justify: 'between', gap: 'sm' }), props.className),
        props.dataMolId,
        slots.default ? slots.default() : props.children,
      )
  },
})
