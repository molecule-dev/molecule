/**
 * Compound sub-components for {@link StorefrontFooter}.
 *
 * @module
 */

import type { Component } from 'solid-js'

import { getClassMap } from '@molecule/app-ui'

import type {
  StorefrontFooterBottomProps,
  StorefrontFooterBrandProps,
  StorefrontFooterColumnHeadingProps,
  StorefrontFooterColumnProps,
  StorefrontFooterColumnsProps,
  StorefrontFooterCopyrightProps,
  StorefrontFooterTaglineProps,
  StorefrontFooterTitleProps,
} from './types.js'

/** Multi-column grid wrapper for {@link StorefrontFooter}. */
export const StorefrontFooterColumns: Component<StorefrontFooterColumnsProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      class={cm.cn(
        cm.maxW('[1280px]'),
        cm.mxAuto,
        cm.sp('px', 6),
        cm.grid({ cols: 1, gap: 'xl' }),
        cm.storefrontChromeFooterColumns,
        props.className,
      )}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </div>
  )
}

/** Brand column wrapper for {@link StorefrontFooter}. */
export const StorefrontFooterBrand: Component<StorefrontFooterBrandProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      class={cm.cn(cm.storefrontChromeFooterBrandCol, props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </div>
  )
}

/** Brand mark heading block for {@link StorefrontFooter}. */
export const StorefrontFooterTitle: Component<StorefrontFooterTitleProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      class={cm.cn(
        cm.textSize('xl'),
        cm.sp('mb', 4),
        cm.storefrontChromeFooterBrand,
        props.className,
      )}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </div>
  )
}

/** Tagline paragraph for {@link StorefrontFooter}. */
export const StorefrontFooterTagline: Component<StorefrontFooterTaglineProps> = (props) => {
  const cm = getClassMap()
  return (
    <p
      class={cm.cn(cm.textSize('sm'), cm.storefrontChromeFooterTagline, props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </p>
  )
}

/** Single column wrapper for {@link StorefrontFooter}. */
export const StorefrontFooterColumn: Component<StorefrontFooterColumnProps> = (props) => {
  const cm = getClassMap()
  return (
    <div class={cm.cn(props.className) || undefined} data-mol-id={props.dataMolId}>
      {props.children}
    </div>
  )
}

/** Column heading for {@link StorefrontFooter}. */
export const StorefrontFooterColumnHeading: Component<StorefrontFooterColumnHeadingProps> = (
  props,
) => {
  const cm = getClassMap()
  return (
    <h4
      class={cm.cn(
        cm.fontWeight('bold'),
        cm.sp('mb', 4),
        cm.textSize('sm'),
        cm.storefrontChromeFooterHeading,
        props.className,
      )}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </h4>
  )
}

/** Bottom divider row for {@link StorefrontFooter}. */
export const StorefrontFooterBottom: Component<StorefrontFooterBottomProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      class={cm.cn(
        cm.maxW('[1280px]'),
        cm.mxAuto,
        cm.sp('px', 6),
        cm.sp('pt', 12),
        cm.sp('mt', 12),
        cm.storefrontChromeFooterDivider,
        props.className,
      )}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </div>
  )
}

/** Copyright paragraph for {@link StorefrontFooter}. */
export const StorefrontFooterCopyright: Component<StorefrontFooterCopyrightProps> = (props) => {
  const cm = getClassMap()
  return (
    <p
      class={cm.cn(cm.textSize('sm'), cm.storefrontChromeFooterCopyright, props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </p>
  )
}
