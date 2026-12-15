import { type JSX, type ReactNode, useId } from 'react'

import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { Avatar } from '@molecule/app-ui-react'
import { Anchor, Box, Pressable, Text } from '@molecule/app-ui-react/elements'

/** Fields describing a contact rendered by ContactDisplay. */
export interface ContactFields {
  name: string
  email?: string
  phone?: string
  role?: ReactNode
  avatarSrc?: string
  address?: ReactNode
  company?: ReactNode
}

/** Props for {@link ContactDisplay}. */
export interface ContactDisplayProps {
  contact: ContactFields
  /** Layout preset. */
  layout?: 'card' | 'row' | 'compact'
  /** Optional right-side actions. */
  actions?: ReactNode
  /** Optional composable child content rendered inside the contact display. */
  children?: ReactNode
  /**
   * Activates the contact: the whole row becomes clickable through a
   * transparent native button covering it, named by the contact name (the
   * name span), so Enter and Space activate it natively. The row's inner
   * controls — the mail/tel links and the `actions` slot — sit above that
   * button and keep their own clicks.
   */
  onClick?: () => void
  /** Extra classes. */
  className?: string
}

/**
 * Formatted contact display — avatar + name + role + email/phone with
 * leading icons + optional address and company. Three layouts for
 * different densities.
 * @param props - Component props (see {@link ContactDisplayProps}).
 */
export function ContactDisplay({
  contact,
  layout = 'card',
  actions: actionsProp,
  children,
  onClick,
  className,
}: ContactDisplayProps): JSX.Element {
  const actions = slot(actionsProp)
  const cm = getClassMap()
  const nameId = useId()
  const { name, email, phone, role, avatarSrc, address, company } = contact
  const isCompact = layout === 'compact'
  const direction = layout === 'card' ? 'col' : 'row'
  const nameClass = cm.cn(cm.textSize(isCompact ? 'sm' : 'base'), cm.fontWeight('semibold'))
  // The row's open control: a transparent native button covering the row
  // (Enter / Space activate it natively), named by the contact name. The
  // first child of the root, and a sibling — not a wrapper — of the row's
  // inner controls, so those stay reachable controls (a button's children
  // are presentational).
  const openButton = onClick ? (
    <Pressable
      as="button"
      type="button"
      aria-labelledby={nameId}
      data-mol-id="contact-display-open"
      onClick={() => onClick()}
      /* mol-bespoke-button: the whole row is the hit area, not a CTA — an empty,
         transparent button over the row; the inline background/border/padding are
         native resets. */
      className={cm.cn(cm.position('absolute'), cm.inset0, cm.cursorPointer)}
      webStyle={{ background: 'transparent', border: 'none', padding: '0' }}
    />
  ) : null
  const detailLineClass = cm.cn(cm.flex({ align: 'center', gap: 'xs' }), cm.textSize('sm'))
  // Only the mail/tel links themselves paint above the open button (not their
  // full-width wrapper line), so clicks on icons or whitespace still open the row.
  const linkClass = cm.cn(cm.link, onClick ? cm.position('relative') : undefined)
  return (
    <Box
      as="div"
      className={cm.cn(
        cm.flex({
          align: layout === 'card' ? 'start' : 'center',
          gap: isCompact ? 'sm' : 'md',
          direction,
        }),
        onClick ? cm.position('relative') : undefined,
        className,
      )}
    >
      {openButton}
      <Box as="div" className={cm.shrink0}>
        <Avatar src={avatarSrc} alt={name} name={name} size={isCompact ? 'sm' : 'md'} />
      </Box>
      <Box as="div" className={cm.cn(cm.flex1, cm.stack(1))}>
        <Box as="div" className={cm.flex({ align: 'baseline', gap: 'sm' })}>
          <Text as="span" id={onClick ? nameId : undefined} className={nameClass}>
            {name}
          </Text>
          {role && (
            <Box as="span" className={cm.textSize('xs')}>
              {role}
            </Box>
          )}
        </Box>
        {company && (
          <Box as="div" className={cm.textSize('sm')}>
            {company}
          </Box>
        )}
        {!isCompact && email && (
          <Box as="div" className={detailLineClass}>
            <Text as="span" aria-hidden>
              ✉
            </Text>
            <Anchor href={`mailto:${email}`} className={linkClass}>
              {email}
            </Anchor>
          </Box>
        )}
        {!isCompact && phone && (
          <Box as="div" className={detailLineClass}>
            <Text as="span" aria-hidden>
              ☎
            </Text>
            <Anchor href={`tel:${phone}`} className={linkClass}>
              {phone}
            </Anchor>
          </Box>
        )}
        {!isCompact && address && (
          <Box as="div" className={detailLineClass}>
            <Text as="span" aria-hidden>
              ⌂
            </Text>
            <Box as="span">{address}</Box>
          </Box>
        )}
      </Box>
      {actions && (
        <Box as="div" className={onClick ? cm.position('relative') : undefined}>
          {actions}
        </Box>
      )}
      {children}
    </Box>
  )
}
