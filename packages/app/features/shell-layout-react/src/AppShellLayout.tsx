import type { JSX, ReactNode } from 'react'

import { getClassMap } from '@molecule/app-ui'
import { Container } from '@molecule/app-ui-react'
import { Box } from '@molecule/app-ui-react/elements'

/** Props accepted by the {@link AppShellLayout} component. */
export interface AppShellLayoutProps {
  /** Slot for the header (typically the app's `<Header />`). */
  header?: ReactNode
  /** Slot for the footer (typically the app's `<Footer />`). */
  footer?: ReactNode
  /** Main content. Pass the app's routed view (e.g. `<RoutedView />` from `@molecule/app-react`) for routed apps. */
  children: ReactNode
  /** Container max-width for the main content. Defaults to `'xl'`. */
  maxWidth?: 'sm' | 'md' | 'lg' | 'xl' | '2xl' | 'full' | string
  /** Extra classes on the outer wrapper. */
  className?: string
  /**
   * Extra classes on the inner `<main>` element. Apps that need
   * vertical rhythm around the routed content (e.g. `cm.sp('py', 8)`)
   * pass it here instead of forking the shell. Omitted by default so
   * the `<main>` carries no padding.
   */
  mainClassName?: string
  /** Extra classes forwarded to the inner `<Container>` element. */
  containerClassName?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/**
 * Top-level page scaffold: header, main (constrained by Container), and footer.
 *
 * Renders `<Box as="div" className={cm.cn(cm.page, cm.appLayout, className)} data-mol-id={dataMolId}>`
 * containing `{header}`, `<main className={mainClassName}><Container maxWidth={maxWidth} className={containerClassName}>{children}</Container></main>`,
 * and `{footer}`. `maxWidth` defaults to `'xl'`, and `<main>` has no padding by default unless
 * `mainClassName` is passed.
 *
 * @param props - Component props (see {@link AppShellLayoutProps}).
 */
export function AppShellLayout({
  header,
  footer,
  children,
  maxWidth = 'xl',
  className,
  mainClassName,
  containerClassName,
  dataMolId,
}: AppShellLayoutProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="div" className={cm.cn(cm.page, cm.appLayout, className)} data-mol-id={dataMolId}>
      {header}
      <Box as="main" className={mainClassName}>
        <Container maxWidth={maxWidth} className={containerClassName}>
          {children}
        </Container>
      </Box>
      {footer}
    </Box>
  )
}
