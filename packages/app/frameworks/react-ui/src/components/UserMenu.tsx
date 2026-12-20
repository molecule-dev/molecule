import type { JSX, ReactNode } from 'react'
import { useState } from 'react'

import type { IconName } from '@molecule/app-icons'
import { useLocation, useTranslation } from '@molecule/app-react'
import { getClassMap } from '@molecule/app-ui'

import { Button } from './Button.js'
import { Icon } from './Icon.js'
import { Modal } from './Modal.js'
import { PanelCloseProvider } from './PanelClose.js'

/**
 * Props for {@link UserMenu}.
 *
 * The inner trigger is a Molecule `<Button>` whose own prop set
 * conflicts with raw `ButtonHTMLAttributes` (color, value, size enums),
 * so this component exposes a curated set of customization points
 * instead of extending HTML attributes. For one-off extra attributes,
 * pass them via `dataMolId` / `className` / `style` props.
 */
export interface UserMenuProps {
  /**
   * Panel content shown inside the drawer/modal (typically the app's
   * `SettingsPanel`). It can dismiss the drawer by calling
   * `usePanelClose()` — no `onClose` prop-threading required.
   */
  children: ReactNode
  /**
   * i18n key for the trigger button's aria-label. Defaults to
   * `'userMenu.open'`. Apps whose existing locales use a different key
   * (e.g. `'userMenu.openButton'`) can override.
   */
  ariaLabelKey?: string
  /** Fallback aria-label if the i18n key is missing. Defaults to `"Open user menu"`. */
  ariaLabelDefault?: string
  /** Icon name for the trigger button. Defaults to `'user'`. */
  triggerIcon?: IconName
  /** Pixel size for the trigger icon. Defaults to 20. */
  triggerIconSize?: number
  /**
   * `data-mol-id` for the trigger button. Defaults to `'user-menu'`.
   * Pass an explicit value to disambiguate when the same page mounts
   * more than one UserMenu.
   */
  dataMolId?: string
  /** Extra className composed onto the trigger button. */
  className?: string
  /** Whether the trigger button is disabled. */
  disabled?: boolean
  /**
   * Override the trigger button's click handler. When provided, called
   * instead of opening the panel — hosts use this to intercept the click
   * (e.g. to open an auth modal for guest users).
   */
  onClick?: () => void
  /**
   * Controlled open state for the drawer. When provided, the parent owns
   * whether the drawer is open and receives toggle/dismiss notifications
   * via {@link onOpenChange}. Omit to let `UserMenu` manage open state
   * internally (including auto-closing on route changes).
   */
  open?: boolean
  /**
   * Initial open state when uncontrolled. Defaults to `false`.
   */
  defaultOpen?: boolean
  /**
   * Called whenever the user opens or dismisses the drawer (trigger click,
   * backdrop/escape close, or `usePanelClose()`). Works in both controlled
   * and uncontrolled modes.
   */
  onOpenChange?: (open: boolean) => void
  /**
   * Which side of the viewport the panel opens from. Defaults to
   * `'right'`. Apps whose sidebar trigger sits on the left should pass
   * `'left'` so the panel opens adjacent to the trigger.
   */
  side?: 'left' | 'right'
  /**
   * Heading displayed in the drawer's top bar beside the close button.
   * Defaults to localized `"Settings"` so the close button sits in its own
   * non-overlapping header row above the scrollable panel sections.
   */
  title?: string
}

/**
 * Avatar-style trigger that opens the app's settings panel in a drawer.
 *
 * The panel content is passed as `children` so apps can mount their own
 * `SettingsPanel` (which diverges per app) inside the shared drawer
 * chrome. Panel content dismisses the drawer via `usePanelClose()`.
 *
 * Ships with `data-mol-id="user-menu"` on the trigger button by
 * default for AI-agent / e2e selection.
 */
export function UserMenu({
  children,
  ariaLabelKey = 'userMenu.open',
  ariaLabelDefault = 'Open user menu',
  triggerIcon = 'user',
  triggerIconSize = 20,
  dataMolId = 'user-menu',
  className,
  disabled,
  onClick,
  open: openProp,
  defaultOpen = false,
  onOpenChange,
  side = 'right',
  title,
}: UserMenuProps): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen)
  const isControlled = openProp !== undefined
  const open = isControlled ? openProp : uncontrolledOpen
  const setOpen = (next: boolean): void => {
    if (!isControlled) setUncontrolledOpen(next)
    onOpenChange?.(next)
  }
  const location = useLocation()

  // Close an uncontrolled drawer whenever the route changes. React Router
  // updates `location` on both in-app navigation and browser back/forward
  // (popstate), so a single check covers both — without it the drawer
  // stays mounted over the next page and blocks clicks underneath. The
  // reset happens during render (React's pattern for state derived from a
  // changed input) so the closed drawer is what commits. Controlled hosts
  // own `open` explicitly (e.g. a `/settings` route that opens the drawer).
  const [seenRoute, setSeenRoute] = useState({
    pathname: location.pathname,
    search: location.search,
  })
  if (seenRoute.pathname !== location.pathname || seenRoute.search !== location.search) {
    setSeenRoute({ pathname: location.pathname, search: location.search })
    if (!isControlled) setUncontrolledOpen(false)
  }

  return (
    <>
      <Button
        variant="ghost"
        size="icon"
        onClick={onClick ?? (() => setOpen(true))}
        aria-label={t(ariaLabelKey, {}, { defaultValue: ariaLabelDefault })}
        data-mol-id={dataMolId}
        // 40x40 trigger floor: the icon-only `size="sm"` button measured
        // 42x26px fleet-wide (flagged as a tiny target in every app QA).
        // Apps can still widen via `className`; the floor is the default.
        className={cm.cn(cm.minH(10), cm.minW(10), className)}
        disabled={disabled}
      >
        <Icon name={triggerIcon} size={triggerIconSize} />
      </Button>
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title={title ?? t('nav.settings', {}, { defaultValue: 'Settings' })}
        className={side === 'left' ? cm.cn(cm.drawer, cm.drawerLeft) : cm.drawer}
      >
        <PanelCloseProvider close={() => setOpen(false)}>{children}</PanelCloseProvider>
      </Modal>
    </>
  )
}
