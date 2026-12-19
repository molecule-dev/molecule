/**
 * Centered auth page layout and field spacing wrapper for Vue apps.
 *
 * @module
 */
import { defineComponent, h, type VNode, type VNodeChild } from 'vue'

import { getClassMap } from '@molecule/app-ui'
import { toChildArray } from '@molecule/app-vue'

/** Props for {@link AuthPageLayout}. */
export interface AuthPageLayoutProps {
  /**
   * Optional page heading (`<h1>`). Rendered screen-reader-only (`cm.srOnly`)
   * by default so auth forms stay clean and minimal without a redundant title
   * above the fields; set {@link showHeading} to `true` to display it visually.
   */
  heading?: string
  /** Display {@link heading} visually instead of screen-reader-only. Defaults to `false`. */
  showHeading?: boolean
  /** Optional subtitle rendered below the heading. */
  subheading?: string
  /** Extra classes applied to the outer centered section. */
  className?: string
  /** Extra classes applied to the inner form wrapper. */
  wrapperClassName?: string
  /** Optional `data-mol-id` attribute on the outer section. */
  dataMolId?: string
  /** Form and supporting auth content (e.g. `<LoginForm />`, `<OAuthButtons />`). */
  children?: VNodeChild
}

/**
 * Standard Molecule centered auth page layout: `cm.authPageBody` wrapping
 * `cm.authFormWrapper` with a narrow-viewport width guard (`min(330px, 100%)`),
 * optional heading/subheading, and composable `children`/default slot.
 */
export const AuthPageLayout = defineComponent({
  name: 'AuthPageLayout',
  props: {
    heading: String,
    showHeading: { type: Boolean, default: false },
    subheading: String,
    className: String,
    wrapperClassName: String,
    dataMolId: String,
    children: null,
  },
  setup(props, { slots }) {
    const cm = getClassMap()

    return (): VNode =>
      h(
        'section',
        {
          class: cm.cn(cm.authPageBody, props.className),
          'data-mol-id': props.dataMolId,
        },
        [
          h('div', { class: cm.cn(cm.authFormWrapper, props.wrapperClassName) }, [
            props.heading
              ? h(
                  'h1',
                  {
                    class: props.showHeading ? cm.cn(cm.pageHeaderTitle, cm.authField) : cm.srOnly,
                  },
                  props.heading,
                )
              : null,
            props.subheading
              ? h('p', { class: cm.cn(cm.textMuted, cm.authField) }, props.subheading)
              : null,
            ...toChildArray(slots.default ? slots.default() : props.children),
          ]),
        ],
      )
  },
})

/** Props for {@link AuthFormField}. */
export interface AuthFormFieldProps {
  /** Extra classes merged onto the field spacing wrapper (`cm.authField`). */
  className?: string
  /** Field input and optional helper text. */
  children?: VNodeChild
}

/**
 * Composable field wrapper matching the spacing rhythm of Molecule's auth forms
 * (`cm.authField`). Use it when passing extra `<FloatingInput>`, `<Select>`, or
 * challenge controls as `children`/default slot into `<LoginForm>`, `<SignupForm>`,
 * `<ForgotPasswordForm>`, or `<ResetPasswordForm>`.
 */
export const AuthFormField = defineComponent({
  name: 'AuthFormField',
  props: {
    className: String,
    children: null,
  },
  setup(props, { slots }) {
    const cm = getClassMap()

    return (): VNode =>
      h(
        'div',
        { class: cm.cn(cm.authField, props.className) },
        toChildArray(slots.default ? slots.default() : props.children),
      )
  },
})
