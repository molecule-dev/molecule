import type { JSX, ReactNode } from 'react'

import { useTranslation } from '@molecule/app-react'
import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { Anchor, Box, Pressable } from '@molecule/app-ui-react/elements'

/** A single navigable item in the settings sidebar. */
export interface SettingsSidebarItem {
  id: string
  label: ReactNode
  icon?: ReactNode
  /** Optional URL; renders the item as an anchor instead of a button when set. */
  href?: string
}

/** Props accepted by the {@link SettingsSidebar} component. */
export interface SettingsSidebarProps {
  items?: SettingsSidebarItem[]
  activeId?: string
  onSelect?: (id: string) => void
  /** Custom nav items or extra content rendered inside the sidebar `<nav>`. */
  children?: ReactNode
  /** Optional footer inside the sidebar (sign-out, plan indicator). */
  footer?: ReactNode
  /**
   * Accessible name for the `<nav>` region. Overrides the translated /
   * `defaultValue` `'Settings'` (prop > `t()` > default).
   */
  ariaLabel?: string
  /** Extra classes. */
  className?: string
}

/**
 * Vertical side-nav for Settings pages. Controlled — caller owns `activeId`.
 *
 * The nav region's accessible name resolves through `t()` with the
 * `settingsContainer.aria.settings` key, so it follows the active locale;
 * `ariaLabel` overrides it.
 *
 * @param props - Component props (see {@link SettingsSidebarProps}).
 */
export function SettingsSidebar({
  items = [],
  activeId,
  onSelect,
  children,
  footer: footerProp,
  ariaLabel,
  className,
}: SettingsSidebarProps): JSX.Element {
  const footer = slot(footerProp)
  const { t } = useTranslation()
  const cm = getClassMap()
  return (
    <Box
      as="nav"
      className={cm.cn(cm.stack(1 as const), className)}
      aria-label={
        ariaLabel ?? t('settingsContainer.aria.settings', undefined, { defaultValue: 'Settings' })
      }
    >
      {items.map((item) => {
        const active = item.id === activeId
        const itemClass = cm.cn(
          cm.flex({ align: 'center', gap: 'sm' }),
          cm.sp('px', 3),
          cm.sp('py', 2),
          cm.textSize('sm'),
          active ? cm.fontWeight('semibold') : cm.fontWeight('medium'),
        )
        if (item.href) {
          return (
            <Anchor
              key={item.id}
              href={item.href}
              onClick={onSelect ? () => onSelect(item.id) : undefined}
              aria-current={active ? 'page' : undefined}
              className={itemClass}
            >
              {item.icon}
              <Box as="span">{item.label}</Box>
            </Anchor>
          )
        }
        return (
          <Pressable
            as="button"
            key={item.id}
            type="button"
            onClick={() => onSelect?.(item.id)}
            aria-current={active ? 'page' : undefined}
            className={itemClass}
          >
            {item.icon}
            <Box as="span">{item.label}</Box>
          </Pressable>
        )
      })}
      {children}
      {footer && (
        <Box as="div" className={cm.sp('mt', 4)}>
          {footer}
        </Box>
      )}
    </Box>
  )
}
