import type { ReactElement, ReactNode } from 'react'
import { useState } from 'react'

import { useTranslation } from '@molecule/app-react'
import { slot } from '@molecule/app-react/render'
import { getClassMap, type WebStyle } from '@molecule/app-ui'
import { Box, Link, Pressable, Text } from '@molecule/app-ui-react/elements'

/** Props for {@link HelpButton}. */
export interface HelpButtonProps {
  /** Optional icon — defaults to "?". */
  icon?: ReactNode
  /** Accessible label — defaults to "Help". */
  label?: string
  /** Click handler — open a help panel, support chat, docs, etc. */
  onClick?: () => void
  /**
   * When provided, the link goes to this destination. An app path navigates in-app through the
   * router, which must then be mounted; a URL outside the app opens in the browser. Mutually
   * exclusive with onClick.
   */
  href?: string
  /** Visual size. Defaults to `'md'`. */
  size?: 'sm' | 'md' | 'lg'
  /** Position when used as a floating button. Defaults to `'bottom-right'`. */
  position?: 'bottom-right' | 'bottom-left' | 'inline'
  /** Show unread/notification dot in the corner. */
  hasNotification?: boolean
  /** Extra classes. */
  className?: string
  /** Optional custom content rendered inside the button (replaces the default "?" glyph). */
  children?: ReactNode
}

const SIZE_MAP = { sm: 40, md: 52, lg: 64 } as const

/**
 * Floating (or inline) help button — opens a support panel, chat
 * widget, or docs. Default icon is "?" but apps can swap in their own.
 *
 * Use `position="inline"` inside other UI to drop the fixed
 * positioning and render as a normal in-flow button.
 * @param props - Component props (see {@link HelpButtonProps}).
 */
export function HelpButton({
  icon: iconProp,
  label,
  onClick,
  href,
  size = 'md',
  position = 'bottom-right',
  hasNotification,
  className,
  children,
}: HelpButtonProps): ReactElement {
  const icon = slot(iconProp)
  const childContent = slot(children)
  const cm = getClassMap()
  const { t } = useTranslation()
  const [hovered, setHovered] = useState(false)
  const dim = SIZE_MAP[size]
  const ariaLabel = label ?? t('helpButton.label', {}, { defaultValue: 'Help' })
  // The corner, the hover animation and the transition are the browser's: web-only paint.
  const style: WebStyle = {
    width: dim,
    height: dim,
    ...(position === 'bottom-right'
      ? { position: 'fixed', right: 24, bottom: 24, zIndex: 40 }
      : position === 'bottom-left'
        ? { position: 'fixed', left: 24, bottom: 24, zIndex: 40 }
        : {}),
    transform: hovered ? 'scale(1.05)' : undefined,
    transition: 'transform 150ms ease',
  }
  const content = (
    <Box
      as="span"
      className={cm.cn(
        cm.flex({ align: 'center', justify: 'center' }),
        cm.roundedFull,
        cm.position('relative'),
      )}
      webStyle={{ width: '100%', height: '100%' }}
    >
      {icon}
      {childContent}
      {icon == null && childContent == null && (
        <Text as="span" aria-hidden webStyle={{ fontSize: dim * 0.45, fontWeight: 700 }}>
          ?
        </Text>
      )}
      {hasNotification && (
        <Box
          as="span"
          aria-hidden
          webStyle={{
            position: 'absolute',
            top: 4,
            right: 4,
            width: 10,
            height: 10,
            borderRadius: '50%',
            background: 'currentColor',
          }}
        />
      )}
    </Box>
  )
  const commonProps = {
    'aria-label': ariaLabel,
    onMouseEnter: () => setHovered(true),
    onMouseLeave: () => setHovered(false),
    className,
    webStyle: style,
  }
  return href ? (
    <Link to={href} {...commonProps}>
      {content}
    </Link>
  ) : (
    <Pressable as="button" type="button" onClick={onClick} {...commonProps}>
      {content}
    </Pressable>
  )
}
