/**
 * UserMenuPopover — an inline (non-modal) popover account menu.
 *
 * Unlike `UserMenu` / `SidebarUserCard` (which open their panel in a
 * `<Modal>` drawer), this family renders the panel inline as an
 * absolutely-positioned popover. It auto-dismisses on route change, raw
 * `popstate`, outside click, and `Escape` — so an SPA navigation never
 * leaves the menu hovering over the next page.
 *
 * Compose it:
 *
 * ```tsx
 * <UserMenuPopover guestName={t('userMenu.guestName', {}, { defaultValue: 'Analyst' })}>
 *   <UserMenuPopoverTrigger />
 *   <UserMenuPopoverPanel>
 *     <Link to="/settings">Settings</Link>
 *     <Link to="/datasets">My datasets</Link>
 *     <UserMenuPopoverSignOut />
 *   </UserMenuPopoverPanel>
 * </UserMenuPopover>
 * ```
 *
 * @module
 */

import React, {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useId,
  useRef,
  useState,
} from 'react'

import { useAuth, useLocation, useTranslation } from '@molecule/app-react'
import { slot } from '@molecule/app-react/render'
import type { ElementHandle } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'
import { Box, Pressable, Text } from '@molecule/app-ui-react/elements'
import { OverlayPortal, useHistoryPop, useOverlayLayer } from '@molecule/app-ui-react/platform'

import { getInitials } from '../utilities/initials.js'

interface AccountUser {
  name?: string | null
  email?: string | null
}

interface UserMenuPopoverContextValue {
  /** Whether the popover panel is currently open. */
  open: boolean
  /** Set the open state. */
  setOpen: (open: boolean) => void
  /** Resolved display name (auth user's name/email, or the guest label). */
  displayName: string
  /** Resolved account email, when the auth user has one. */
  email: string | undefined
  /**
   * Shared id linking the trigger's `aria-controls` to the panel's `id` —
   * this is a disclosure (a plain toggled region), not a `role="menu"`, so
   * the pairing is the standard `aria-expanded` + `aria-controls` contract
   * rather than `aria-haspopup="menu"`.
   */
  panelId: string
}

const UserMenuPopoverContext = createContext<UserMenuPopoverContextValue | null>(null)

/**
 * Returns the nearest `UserMenuPopoverContext` value, throwing if not inside a `UserMenuPopover`.
 */
function usePopoverContext(component: string): UserMenuPopoverContextValue {
  const ctx = useContext(UserMenuPopoverContext)
  if (!ctx) {
    throw new Error(`<${component}> must be rendered inside <UserMenuPopover>`)
  }
  return ctx
}

/**
 * Props for {@link UserMenuPopover}.
 */
export interface UserMenuPopoverProps {
  /**
   * The trigger and panel — typically `<UserMenuPopoverTrigger />` and
   * `<UserMenuPopoverPanel>`.
   */
  children: ReactNode
  /**
   * Label shown when there is no authenticated user. Defaults to the
   * `userMenuPopover.guest` translation (English fallback `"Account"`).
   */
  guestName?: string
  /** Extra className composed onto the relative-positioned container. */
  className?: string
}

/**
 * Container for the inline popover account menu. Owns the open state and
 * the auto-dismiss behaviour (route change, `popstate`, outside click,
 * `Escape`), and provides the resolved account identity to its
 * sub-components via context.
 *
 * @param props - The popover children, optional guest label, and className.
 * @returns The relative-positioned popover container.
 */
export function UserMenuPopover({
  children,
  guestName,
  className,
}: UserMenuPopoverProps): React.JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  const auth = useAuth<AccountUser>()
  const user = auth.user
  const location = useLocation()
  const [open, setOpen] = useState(false)
  const containerRef = useRef<ElementHandle>(null)
  const panelId = useId()
  const close = useCallback(() => setOpen(false), [])
  const layer = useOverlayLayer({
    open,
    kind: 'popover',
    surface: containerRef,
    anchor: containerRef,
    dismissKey: true,
    outside: { inside: [containerRef], phase: 'start' },
    onDismiss: close,
  })
  useHistoryPop(close, containerRef)

  // Close on route change so the panel never sticks across navigations.
  // Adjusted during render (React's pattern for state derived from a changed
  // input) so the closed panel is what commits.
  const [seenRoute, setSeenRoute] = useState({
    pathname: location.pathname,
    search: location.search,
    hash: location.hash,
  })
  if (
    seenRoute.pathname !== location.pathname ||
    seenRoute.search !== location.search ||
    seenRoute.hash !== location.hash
  ) {
    setSeenRoute({ pathname: location.pathname, search: location.search, hash: location.hash })
    setOpen(false)
  }

  const resolvedGuest = guestName ?? t('userMenuPopover.guest', {}, { defaultValue: 'Account' })
  const displayName = user?.name ?? user?.email ?? resolvedGuest
  const email = user?.email ?? undefined

  return (
    <Box as="div" ref={containerRef} className={cm.cn(cm.position('relative'), className)}>
      <OverlayPortal layer={layer} presentation="inline" server="inline">
        <UserMenuPopoverContext.Provider value={{ open, setOpen, displayName, email, panelId }}>
          {children}
        </UserMenuPopoverContext.Provider>
      </OverlayPortal>
    </Box>
  )
}

/**
 * Props for {@link UserMenuPopoverTrigger}.
 */
export interface UserMenuPopoverTriggerProps {
  /** Trigger content in place of the account summary. */
  children?: ReactNode
  /** i18n key for the trigger's aria-label. Default: `'userMenu.open'`. */
  ariaLabelKey?: string
  /** Fallback aria-label if the i18n key is missing. Default: `'Open user menu'`. */
  ariaLabelDefault?: string
  /** `data-mol-id` for the trigger button. Default: `'user-menu'`. */
  dataMolId?: string
  /** Extra className composed onto the trigger button. */
  className?: string
}

/**
 * The trigger button: an initials avatar plus the account name and email,
 * styled as a full-width sidebar card. Toggles the popover panel.
 *
 * @param props - aria-label overrides, `data-mol-id`, and className.
 * @returns The popover trigger button.
 */
export function UserMenuPopoverTrigger({
  children,
  ariaLabelKey = 'userMenu.open',
  ariaLabelDefault = 'Open user menu',
  dataMolId = 'user-menu',
  className,
}: UserMenuPopoverTriggerProps): React.JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  const { open, setOpen, displayName, email, panelId } = usePopoverContext('UserMenuPopoverTrigger')
  return (
    <Pressable
      as="button"
      type="button"
      onClick={() => setOpen(!open)}
      // Disclosure pattern, not a menu: the panel renders a header + a
      // `<nav>` of arbitrary links, which is invalid content for
      // `role="menu"` (that role may contain ONLY `menuitem` descendants —
      // a screen reader announces "menu, 0 items" and menu-specific
      // navigation keys do nothing). `aria-expanded` + `aria-controls` is
      // the standard disclosure-button contract; no `aria-haspopup` needed.
      aria-expanded={open}
      aria-controls={panelId}
      aria-label={t(ariaLabelKey, {}, { defaultValue: ariaLabelDefault })}
      data-mol-id={dataMolId}
      className={cm.cn(
        cm.flex({ align: 'center', gap: 'sm' }),
        cm.sp('px', 3),
        cm.sp('py', 3),
        cm.userMenuPopoverTrigger,
        className,
      )}
    >
      {slot(children) ?? (
        <>
          <Text
            as="span"
            aria-hidden="true"
            className={cm.cn(
              cm.w(10),
              cm.h(10),
              cm.roundedFull,
              cm.flex({ align: 'center', justify: 'center' }),
              cm.textSize('sm'),
              cm.fontWeight('bold'),
              cm.shrink0,
            )}
            webStyle={{
              backgroundColor: 'var(--color-primary)',
              color: 'var(--color-on-primary, #ffffff)',
            }}
          >
            {getInitials(displayName)}
          </Text>
          <Box as="span" className={cm.cn(cm.flex1, cm.minW(0))}>
            <Text
              as="span"
              className={cm.cn(
                cm.textSize('sm'),
                cm.fontWeight('semibold'),
                cm.displayBlock,
                cm.textTruncate,
              )}
            >
              {displayName}
            </Text>
            {email ? (
              <Text
                as="span"
                className={cm.cn(cm.textSize('xs'), cm.displayBlock, cm.textTruncate, cm.textMuted)}
              >
                {email}
              </Text>
            ) : null}
          </Box>
        </>
      )}
    </Pressable>
  )
}

/**
 * Props for {@link UserMenuPopoverPanel}.
 */
export interface UserMenuPopoverPanelProps {
  /**
   * Panel body — typically a set of `<Link>` nav items and a
   * `<UserMenuPopoverSignOut />`. Rendered inside a `<nav>` below the
   * built-in identity header.
   */
  children: ReactNode
  /** Extra className composed onto the absolute-positioned panel. */
  className?: string
  /** i18n key for the panel's aria-label. Default: `'userMenu.panelLabel'`. */
  ariaLabelKey?: string
  /** Fallback aria-label if the i18n key is missing. Default: `'Account menu'`. */
  ariaLabelDefault?: string
  /** `data-mol-id` for the panel. Default: `'user-menu-panel'`. */
  dataMolId?: string
}

/**
 * The popover panel: an absolutely-positioned card with a built-in
 * identity header (name + email) and a `<nav>` wrapping the caller's nav
 * items. Renders nothing while the popover is closed.
 *
 * Provides only the structural concerns (absolute positioning above the
 * trigger, `rounded-xl` border frame, the header/nav layout). Cosmetic
 * choices — width, background, padding, shadow — are per-app: pass them
 * via `className`. `cn()` concatenates (it does not tailwind-merge), so
 * the panel never bakes a width/background the caller would have to
 * fight.
 *
 * @param props - The nav children, className, and aria-label overrides.
 * @returns The popover panel, or `null` when closed.
 */
export function UserMenuPopoverPanel({
  children,
  className,
  ariaLabelKey = 'userMenu.panelLabel',
  ariaLabelDefault = 'Account menu',
  dataMolId = 'user-menu-panel',
}: UserMenuPopoverPanelProps): React.JSX.Element | null {
  const cm = getClassMap()
  const { t } = useTranslation()
  const { open, displayName, email, panelId } = usePopoverContext('UserMenuPopoverPanel')
  if (!open) return null
  return (
    // A disclosure region, not role="menu": the panel renders a header PLUS
    // a `<nav>` of arbitrary caller-supplied links, which is invalid
    // content for role="menu" (that role may contain ONLY `menuitem`
    // descendants — a screen reader announced "menu, 0 items" and
    // menu-specific navigation keys did nothing). `id` pairs with the
    // trigger's `aria-controls`; the accessible name lives on the `<nav>`
    // landmark below (a bare, roleless `<div>` does not expose
    // `aria-label` to the accessibility tree the way a real landmark does).
    <Box
      as="div"
      id={panelId}
      data-mol-id={dataMolId}
      className={cm.cn(cm.userMenuPopoverPanel, className)}
    >
      <Box as="header" className={cm.cn(cm.sp('pb', 4), cm.userMenuPopoverHeader)}>
        <Text as="p" className={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'))}>
          {displayName}
        </Text>
        {email ? (
          <Text as="p" className={cm.cn(cm.textSize('xs'), cm.textMuted)}>
            {email}
          </Text>
        ) : null}
      </Box>
      <Box
        as="nav"
        className={cm.cn(cm.sp('mt', 4), cm.stack(1))}
        aria-label={t(ariaLabelKey, {}, { defaultValue: ariaLabelDefault })}
      >
        {children}
      </Box>
    </Box>
  )
}

/**
 * Returns a callback that closes the enclosing `UserMenuPopover`. Useful
 * for nav-item `onClick` handlers that should dismiss the popover even
 * when they don't change the route. Returns a no-op when called outside
 * a `UserMenuPopover`.
 *
 * @returns A function that closes the popover.
 */
export function useUserMenuPopoverClose(): () => void {
  const ctx = useContext(UserMenuPopoverContext)
  if (!ctx) return () => {}
  return () => ctx.setOpen(false)
}

/**
 * Props for {@link UserMenuPopoverSignOut}.
 */
export interface UserMenuPopoverSignOutProps {
  /** Button content in place of the sign-out label. */
  children?: ReactNode
  /** i18n key for the button label. Default: `'userMenu.signOut'`. */
  labelKey?: string
  /** Fallback label if the i18n key is missing. Default: `'Sign out'`. */
  labelDefault?: string
  /** `data-mol-id` for the button. Default: `'user-menu-sign-out'`. */
  dataMolId?: string
  /** Extra className composed onto the button. */
  className?: string
}

/**
 * The sign-out nav item — closes the popover and calls `auth.logout()`.
 * Drop it in as the last child of `<UserMenuPopoverPanel>`.
 *
 * @param props - Label overrides, `data-mol-id`, and className.
 * @returns The sign-out button.
 */
export function UserMenuPopoverSignOut({
  children,
  labelKey = 'userMenu.signOut',
  labelDefault = 'Sign out',
  dataMolId = 'user-menu-sign-out',
  className,
}: UserMenuPopoverSignOutProps): React.JSX.Element | null {
  const cm = getClassMap()
  const { t } = useTranslation()
  const auth = useAuth()
  const { setOpen } = usePopoverContext('UserMenuPopoverSignOut')
  if (!auth.isAuthenticated) return null
  return (
    <Pressable
      as="button"
      type="button"
      data-mol-id={dataMolId}
      onClick={async () => {
        setOpen(false)
        try {
          await auth.logout()
        } catch (_error) {
          // A logout failure should not crash the panel — the user is already
          // treated as signed-out from the UI perspective; the provider may
          // clean up asynchronously or retry on the next request.
        }
      }}
      className={cm.cn(
        cm.sp('px', 3),
        cm.sp('py', 2),
        cm.textSize('sm'),
        cm.fontWeight('semibold'),
        cm.displayBlock,
        cm.w('full'),
        cm.textError,
        cm.userMenuPopoverSignOut,
        className,
      )}
    >
      {slot(children) ?? t(labelKey, {}, { defaultValue: labelDefault })}
    </Pressable>
  )
}
