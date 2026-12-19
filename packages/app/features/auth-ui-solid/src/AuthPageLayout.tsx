import { type Component, type JSX, Show } from 'solid-js'

import { getClassMap } from '@molecule/app-ui'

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
  children?: JSX.Element
}

/**
 * Standard Molecule centered auth page layout: `cm.authPageBody` wrapping
 * `cm.authFormWrapper` with a narrow-viewport width guard (`min(330px, 100%)`),
 * optional heading/subheading, and composable `children`.
 *
 * @param props - Component props (see {@link AuthPageLayoutProps}).
 */
export const AuthPageLayout: Component<AuthPageLayoutProps> = (props) => {
  const cm = getClassMap()
  return (
    <section class={cm.cn(cm.authPageBody, props.className)} data-mol-id={props.dataMolId}>
      <div class={cm.cn(cm.authFormWrapper, props.wrapperClassName)}>
        <Show when={props.heading}>
          <h1 class={props.showHeading ? cm.cn(cm.pageHeaderTitle, cm.authField) : cm.srOnly}>
            {props.heading}
          </h1>
        </Show>
        <Show when={props.subheading}>
          <p class={cm.cn(cm.textMuted, cm.authField)}>{props.subheading}</p>
        </Show>
        {props.children}
      </div>
    </section>
  )
}

/** Props for {@link AuthFormField}. */
export interface AuthFormFieldProps {
  /** Extra classes merged onto the field spacing wrapper (`cm.authField`). */
  className?: string
  /** Field input and optional helper text. */
  children?: JSX.Element
}

/**
 * Composable field wrapper matching the spacing rhythm of Molecule's auth forms
 * (`cm.authField`). Use it when passing extra `<FloatingInput>`, `<Select>`, or
 * challenge controls as `children` into `<LoginForm>`, `<SignupForm>`,
 * `<ForgotPasswordForm>`, or `<ResetPasswordForm>`.
 *
 * @param props - Component props (see {@link AuthFormFieldProps}).
 */
export const AuthFormField: Component<AuthFormFieldProps> = (props) => {
  const cm = getClassMap()
  return <div class={cm.cn(cm.authField, props.className)}>{props.children}</div>
}
