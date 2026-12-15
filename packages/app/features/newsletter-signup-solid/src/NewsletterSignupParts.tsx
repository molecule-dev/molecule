/**
 * Solid composable sub-components for {@link NewsletterSignup}: title,
 * description, error alert, and success wrapper.
 *
 * @module
 */

import type { Component } from 'solid-js'

import { getClassMap } from '@molecule/app-ui'

import type {
  NewsletterSignupDescriptionProps,
  NewsletterSignupErrorProps,
  NewsletterSignupSuccessProps,
  NewsletterSignupTitleProps,
} from './types.js'

/**
 * Form heading for {@link NewsletterSignup}.
 *
 * @param props - Component props (see {@link NewsletterSignupTitleProps}).
 * @returns The rendered heading.
 */
export const NewsletterSignupTitle: Component<NewsletterSignupTitleProps> = (props) => {
  const cm = getClassMap()
  return (
    <h4
      data-mol-id={props.dataMolId}
      class={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'), props.className)}
    >
      {props.children}
    </h4>
  )
}

/**
 * Supporting description copy for {@link NewsletterSignup}.
 *
 * @param props - Component props (see {@link NewsletterSignupDescriptionProps}).
 * @returns The rendered description paragraph.
 */
export const NewsletterSignupDescription: Component<NewsletterSignupDescriptionProps> = (props) => {
  const cm = getClassMap()
  return (
    <p data-mol-id={props.dataMolId} class={cm.cn(cm.textSize('sm'), props.className)}>
      {props.children}
    </p>
  )
}

/**
 * Subscription error alert for {@link NewsletterSignup}.
 *
 * @param props - Component props (see {@link NewsletterSignupErrorProps}).
 * @returns The rendered error alert.
 */
export const NewsletterSignupError: Component<NewsletterSignupErrorProps> = (props) => {
  const cm = getClassMap()
  return (
    <p role="alert" data-mol-id={props.dataMolId} class={cm.cn(cm.textSize('sm'), props.className)}>
      {props.children}
    </p>
  )
}

/**
 * Success state container for {@link NewsletterSignup}.
 *
 * @param props - Component props (see {@link NewsletterSignupSuccessProps}).
 * @returns The rendered success wrapper.
 */
export const NewsletterSignupSuccess: Component<NewsletterSignupSuccessProps> = (props) => {
  const cm = getClassMap()
  return (
    <div data-mol-id={props.dataMolId} class={cm.cn(props.className) || undefined}>
      {props.children}
    </div>
  )
}
