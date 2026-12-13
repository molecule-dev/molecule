import type { JSX, ReactNode } from 'react'

import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { Box } from '@molecule/app-ui-react/elements'

/** Props accepted by the {@link SettingsLayout} component. */
export interface SettingsLayoutProps {
  /** Optional left-side navigation (typically `<SettingsSidebar>`). Omit for single-column pages. */
  sidebar?: ReactNode
  /** Main content area (usually one or more `<SettingsSection>`s). */
  children: ReactNode
  /**
   * Optional header (breadcrumb, title, save button) rendered above both
   * columns. NOT sticky — apply your own sticky positioning if needed.
   */
  header?: ReactNode
  /** Extra classes on the outer wrapper. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/**
 * Two-column Settings page scaffold: sidebar on the left, content on the
 * right, optional (non-sticky) header above both.
 * @param props - Component props (see {@link SettingsLayoutProps}).
 */
export function SettingsLayout({
  sidebar: sidebarProp,
  children,
  header,
  className,
  dataMolId,
}: SettingsLayoutProps): JSX.Element {
  const sidebar = slot(sidebarProp)
  const cm = getClassMap()
  return (
    <Box as="div" data-mol-id={dataMolId} className={cm.cn(cm.stack(4), className)}>
      {header}
      <Box as="div" className={cm.flex({ align: 'start', gap: 'lg' })}>
        {sidebar && (
          <Box as="aside" className={cm.shrink0}>
            {sidebar}
          </Box>
        )}
        <Box as="main" className={cm.flex1}>
          <Box as="div" className={cm.stack(6)}>
            {children}
          </Box>
        </Box>
      </Box>
    </Box>
  )
}
