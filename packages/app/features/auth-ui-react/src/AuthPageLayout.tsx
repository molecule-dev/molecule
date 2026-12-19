import type { JSX, ReactNode } from 'react'

import { getClassMap } from '@molecule/app-ui'
import { Box, Text } from '@molecule/app-ui-react/elements'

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
  children?: ReactNode
}

/**
 * Standard Molecule centered auth page layout: `cm.authPageBody` wrapping
 * `cm.authFormWrapper` with a narrow-viewport width guard (`min(330px, 100%)`),
 * optional heading/subheading, and composable `children`.
 *
 * @param props - Component props (see {@link AuthPageLayoutProps}).
 */
export function AuthPageLayout({
  heading,
  showHeading = false,
  subheading,
  className,
  wrapperClassName,
  dataMolId,
  children,
}: AuthPageLayoutProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="section" className={cm.cn(cm.authPageBody, className)} data-mol-id={dataMolId}>
      <Box as="div" className={cm.cn(cm.authFormWrapper, wrapperClassName)}>
        {heading ? (
          <Text
            as="h1"
            className={showHeading ? cm.cn(cm.pageHeaderTitle, cm.authField) : cm.srOnly}
          >
            {heading}
          </Text>
        ) : null}
        {subheading ? (
          <Text as="p" className={cm.cn(cm.textMuted, cm.authField)}>
            {subheading}
          </Text>
        ) : null}
        {children}
      </Box>
    </Box>
  )
}

/** Props for {@link AuthFormField}. */
export interface AuthFormFieldProps {
  /** Extra classes merged onto the field spacing wrapper (`cm.authField`). */
  className?: string
  /** Field input and optional helper text. */
  children?: ReactNode
}

/**
 * Composable field wrapper matching the spacing rhythm of Molecule's auth forms
 * (`cm.authField`). Use it when passing extra `<FloatingInput>`, `<Select>`, or
 * challenge controls as `children` into `<LoginForm>`, `<SignupForm>`,
 * `<ForgotPasswordForm>`, or `<ResetPasswordForm>`.
 *
 * @param props - Component props (see {@link AuthFormFieldProps}).
 */
export function AuthFormField({ className, children }: AuthFormFieldProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="div" className={cm.cn(cm.authField, className)}>
      {children}
    </Box>
  )
}
