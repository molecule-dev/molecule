/**
 * Solid composable sub-components for {@link ContactForm}: header, title,
 * description, error alert, and success wrapper.
 *
 * @module
 */

import type { Component } from 'solid-js'

import { getClassMap } from '@molecule/app-ui'

import type {
  ContactFormDescriptionProps,
  ContactFormErrorProps,
  ContactFormHeaderProps,
  ContactFormSuccessProps,
  ContactFormTitleProps,
} from './types.js'

/**
 * Header region for {@link ContactForm}.
 *
 * @param props - Component props (see {@link ContactFormHeaderProps}).
 * @returns The rendered header.
 */
export const ContactFormHeader: Component<ContactFormHeaderProps> = (props) => {
  const cm = getClassMap()
  return (
    <header data-mol-id={props.dataMolId} class={cm.cn(cm.stack(1), props.className)}>
      {props.children}
    </header>
  )
}

/**
 * Form heading for {@link ContactForm}.
 *
 * @param props - Component props (see {@link ContactFormTitleProps}).
 * @returns The rendered heading.
 */
export const ContactFormTitle: Component<ContactFormTitleProps> = (props) => {
  const cm = getClassMap()
  return (
    <h3
      data-mol-id={props.dataMolId}
      class={cm.cn(cm.textSize('lg'), cm.fontWeight('semibold'), props.className)}
    >
      {props.children}
    </h3>
  )
}

/**
 * Supporting description copy for {@link ContactForm}.
 *
 * @param props - Component props (see {@link ContactFormDescriptionProps}).
 * @returns The rendered description paragraph.
 */
export const ContactFormDescription: Component<ContactFormDescriptionProps> = (props) => {
  const cm = getClassMap()
  return (
    <p data-mol-id={props.dataMolId} class={cm.cn(cm.textSize('sm'), props.className)}>
      {props.children}
    </p>
  )
}

/**
 * Submission error alert for {@link ContactForm}.
 *
 * @param props - Component props (see {@link ContactFormErrorProps}).
 * @returns The rendered error alert.
 */
export const ContactFormError: Component<ContactFormErrorProps> = (props) => {
  const cm = getClassMap()
  return (
    <p role="alert" data-mol-id={props.dataMolId} class={cm.cn(cm.textSize('sm'), props.className)}>
      {props.children}
    </p>
  )
}

/**
 * Success state container for {@link ContactForm}.
 *
 * @param props - Component props (see {@link ContactFormSuccessProps}).
 * @returns The rendered success container.
 */
export const ContactFormSuccess: Component<ContactFormSuccessProps> = (props) => {
  const cm = getClassMap()
  return (
    <div data-mol-id={props.dataMolId} class={cm.cn(props.className) || undefined}>
      {props.children}
    </div>
  )
}
