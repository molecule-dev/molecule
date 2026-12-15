import type { JSX, ReactNode } from 'react'

import { useTranslation } from '@molecule/app-react'
import { getClassMap } from '@molecule/app-ui'
import { Box, Pressable } from '@molecule/app-ui-react/elements'

import type { NavItem } from './types.js'

/** Props for {@link AppShellBottomNav}. */
export interface AppShellBottomNavProps {
  /** Composable children rendered inside the bottom nav bar. */
  children?: ReactNode
  /** Tab items (optional when composing with `children`). */
  items?: NavItem[]
  activeId?: string
  onItemClick?: (item: NavItem) => void
  /** Extra classes. */
  className?: string
}

/**
 * Mobile/tablet bottom tab bar — typically 3–5 primary nav destinations.
 * Each item shows icon + short label. On desktop layouts this is usually
 * hidden via parent-level responsive chrome.
 * @param props - Component props (see {@link AppShellBottomNavProps}).
 */
export function AppShellBottomNav({
  children,
  items = [],
  activeId,
  onItemClick,
  className,
}: AppShellBottomNavProps): JSX.Element {
  const { t } = useTranslation()
  const cm = getClassMap()
  return (
    <Box
      as="nav"
      aria-label={t('navChrome.aria.bottom', undefined, { defaultValue: 'Bottom' })}
      className={cm.cn(cm.flex({ align: 'stretch' }), className)}
    >
      {items.map((it) => (
        <Pressable
          as="button"
          key={it.id}
          type="button"
          onClick={() => onItemClick?.(it)}
          disabled={it.disabled}
          aria-current={it.id === activeId ? 'page' : undefined}
          className={cm.cn(
            cm.flex1,
            cm.flex({ direction: 'col', align: 'center', justify: 'center', gap: 'xs' }),
            cm.sp('py', 2),
            cm.textSize('xs'),
            it.id === activeId ? cm.fontWeight('semibold') : cm.fontWeight('medium'),
          )}
        >
          {it.icon}
          <Box as="span">{it.label}</Box>
        </Pressable>
      ))}
      {children}
    </Box>
  )
}
