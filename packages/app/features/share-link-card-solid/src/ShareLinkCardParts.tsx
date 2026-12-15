/**
 * Compound sub-components for {@link ShareLinkCard}.
 *
 * @module
 */

import type { Component } from 'solid-js'

import { getClassMap } from '@molecule/app-ui'

import type {
  ShareLinkCardDescriptionProps,
  ShareLinkCardFooterProps,
  ShareLinkCardHeaderProps,
  ShareLinkCardQrProps,
  ShareLinkCardTitleProps,
} from './types.js'

/**
 * Header container for {@link ShareLinkCard} title and description.
 *
 * @param props - Component props (see {@link ShareLinkCardHeaderProps}).
 * @returns The rendered header element.
 */
export const ShareLinkCardHeader: Component<ShareLinkCardHeaderProps> = (props) => {
  const cm = getClassMap()
  return (
    <header class={cm.cn(cm.stack(1 as const), props.className)} data-mol-id={props.dataMolId}>
      {props.children}
    </header>
  )
}

/**
 * Heading for {@link ShareLinkCard}.
 *
 * @param props - Component props (see {@link ShareLinkCardTitleProps}).
 * @returns The rendered title element.
 */
export const ShareLinkCardTitle: Component<ShareLinkCardTitleProps> = (props) => {
  const cm = getClassMap()
  return (
    <h3
      class={cm.cn(cm.textSize('base'), cm.fontWeight('semibold'), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </h3>
  )
}

/**
 * Supporting description text for {@link ShareLinkCard}.
 *
 * @param props - Component props (see {@link ShareLinkCardDescriptionProps}).
 * @returns The rendered description element.
 */
export const ShareLinkCardDescription: Component<ShareLinkCardDescriptionProps> = (props) => {
  const cm = getClassMap()
  return (
    <p class={cm.cn(cm.textSize('sm'), props.className)} data-mol-id={props.dataMolId}>
      {props.children}
    </p>
  )
}

/**
 * Centered container for a QR code inside {@link ShareLinkCard}.
 *
 * @param props - Component props (see {@link ShareLinkCardQrProps}).
 * @returns The rendered QR container element.
 */
export const ShareLinkCardQr: Component<ShareLinkCardQrProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      class={cm.cn(
        cm.flex({ align: 'center', justify: 'center' }),
        cm.sp('py', 2),
        props.className,
      )}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </div>
  )
}

/**
 * Footer row for {@link ShareLinkCard} controls or secondary actions.
 *
 * @param props - Component props (see {@link ShareLinkCardFooterProps}).
 * @returns The rendered footer row element.
 */
export const ShareLinkCardFooter: Component<ShareLinkCardFooterProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      class={cm.cn(cm.flex({ align: 'center', justify: 'between', gap: 'sm' }), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </div>
  )
}
