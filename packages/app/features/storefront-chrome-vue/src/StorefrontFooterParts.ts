/**
 * Compound sub-components for {@link StorefrontFooter}.
 *
 * @module
 */

import { defineComponent, h, type VNode, type VNodeChild } from 'vue'

import { getClassMap } from '@molecule/app-ui'
import { toChildArray } from '@molecule/app-vue'

/**
 * Renders a storefront footer region's content on its styled root.
 *
 * @param tag - The root element tag.
 * @param className - The merged classes (or `undefined`).
 * @param dataMolId - Optional `data-mol-id` attribute.
 * @param children - The region's content.
 * @returns The rendered region VNode.
 */
function renderRegion(
  tag: 'div' | 'p' | 'h4',
  className: string | undefined,
  dataMolId: string | undefined,
  children: VNodeChild,
): VNode {
  return h(tag, { class: className, 'data-mol-id': dataMolId }, toChildArray(children))
}

/** Multi-column grid wrapper for {@link StorefrontFooter}. */
export const StorefrontFooterColumns = defineComponent({
  name: 'StorefrontFooterColumns',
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
        cm.cn(
          cm.maxW('[1280px]'),
          cm.mxAuto,
          cm.sp('px', 6),
          cm.grid({ cols: 1, gap: 'xl' }),
          cm.storefrontChromeFooterColumns,
          props.className,
        ),
        props.dataMolId,
        slots.default ? slots.default() : props.children,
      )
  },
})

/** Brand column wrapper for {@link StorefrontFooter}. */
export const StorefrontFooterBrand = defineComponent({
  name: 'StorefrontFooterBrand',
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
        cm.cn(cm.storefrontChromeFooterBrandCol, props.className),
        props.dataMolId,
        slots.default ? slots.default() : props.children,
      )
  },
})

/** Brand mark heading block for {@link StorefrontFooter}. */
export const StorefrontFooterTitle = defineComponent({
  name: 'StorefrontFooterTitle',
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
        cm.cn(cm.textSize('xl'), cm.sp('mb', 4), cm.storefrontChromeFooterBrand, props.className),
        props.dataMolId,
        slots.default ? slots.default() : props.children,
      )
  },
})

/** Tagline paragraph for {@link StorefrontFooter}. */
export const StorefrontFooterTagline = defineComponent({
  name: 'StorefrontFooterTagline',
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
        cm.cn(cm.textSize('sm'), cm.storefrontChromeFooterTagline, props.className),
        props.dataMolId,
        slots.default ? slots.default() : props.children,
      )
  },
})

/** Single column wrapper for {@link StorefrontFooter}. */
export const StorefrontFooterColumn = defineComponent({
  name: 'StorefrontFooterColumn',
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
        cm.cn(props.className) || undefined,
        props.dataMolId,
        slots.default ? slots.default() : props.children,
      )
  },
})

/** Column heading for {@link StorefrontFooter}. */
export const StorefrontFooterColumnHeading = defineComponent({
  name: 'StorefrontFooterColumnHeading',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      renderRegion(
        'h4',
        cm.cn(
          cm.fontWeight('bold'),
          cm.sp('mb', 4),
          cm.textSize('sm'),
          cm.storefrontChromeFooterHeading,
          props.className,
        ),
        props.dataMolId,
        slots.default ? slots.default() : props.children,
      )
  },
})

/** Bottom divider row for {@link StorefrontFooter}. */
export const StorefrontFooterBottom = defineComponent({
  name: 'StorefrontFooterBottom',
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
        cm.cn(
          cm.maxW('[1280px]'),
          cm.mxAuto,
          cm.sp('px', 6),
          cm.sp('pt', 12),
          cm.sp('mt', 12),
          cm.storefrontChromeFooterDivider,
          props.className,
        ),
        props.dataMolId,
        slots.default ? slots.default() : props.children,
      )
  },
})

/** Copyright paragraph for {@link StorefrontFooter}. */
export const StorefrontFooterCopyright = defineComponent({
  name: 'StorefrontFooterCopyright',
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
        cm.cn(cm.textSize('sm'), cm.storefrontChromeFooterCopyright, props.className),
        props.dataMolId,
        slots.default ? slots.default() : props.children,
      )
  },
})
