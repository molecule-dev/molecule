/**
 * Renders the signed-in user's profile avatar beside their own chat messages
 * (SOC1). When the host supplies a safe, renderable avatar
 * ({@link ChatPanelProps.userAvatar}, gated by {@link resolveUserAvatar}) it shows
 * the real image; otherwise it falls back to the generic `user` glyph from the
 * bonded icon set — so the column is always present and the layout never shifts.
 *
 * @module
 */

import { type JSX, type ReactNode, useState } from 'react'

import { resolveUserAvatar } from '@molecule/app-ide-panel-logic'
import { useTranslation } from '@molecule/app-react'
import { getClassMap } from '@molecule/app-ui'

import { Icon } from './Icon.js'

/**
 * Props for {@link UserAvatar}.
 */
export interface UserAvatarProps {
  children?: ReactNode
  className?: string
  /**
   * The signed-in user's avatar — an inline `data:image/*` URI or an `http(s)`
   * URL from their profile metadata. Unsafe / unset / oversized values are
   * ignored (see {@link resolveUserAvatar}) and the generic icon is shown.
   */
  userAvatar?: string | null
  /**
   * The message author's display name, for a TEAMMATE's message. When set and
   * there is no renderable avatar, the fallback tile shows the name's initial
   * (e.g. "T" for Test) instead of the generic `user` glyph — so a teammate
   * without a profile picture is still identifiable at a glance and is NEVER
   * shown with the viewer's own avatar. Also used as the accessible label /
   * image alt in place of the solo "You".
   */
  name?: string
  /** Diameter of the avatar in pixels. Defaults to 24. */
  size?: number
  /**
   * Optional click handler. When supplied, the avatar becomes an interactive
   * button (pointer cursor, hover/focus ring, keyboard- and screen-reader
   * accessible) that opens the user's profile — the host decides what to show.
   * When omitted (the default) the avatar renders exactly as before: a static,
   * non-interactive image/icon, so existing call sites are unaffected.
   */
  onClick?: () => void
}

/**
 * Renders the user's avatar image, or the generic `user` icon when there is no
 * safe, renderable avatar. When {@link UserAvatarProps.onClick} is provided the
 * visual is wrapped in an accessible button so the avatar can open the user's
 * profile.
 *
 * @param props - {@link UserAvatarProps}.
 * @returns The avatar image or icon fallback, optionally wrapped in a button.
 */
export function UserAvatar({
  children,
  className,
  userAvatar,
  name,
  size = 24,
  onClick,
}: UserAvatarProps): JSX.Element {
  const { t } = useTranslation()
  const cm = getClassMap()
  const [hover, setHover] = useState(false)
  const src = resolveUserAvatar(userAvatar)
  // A whitespace-only (or empty) name is no name: it initials to nothing, and
  // the label below drops to '' so the fallback tile renders decorative
  // (aria-hidden, no image role) instead of announcing a blank.
  const trimmedName = name?.trim() ?? ''
  // The avatar identifies the message's sender: the author's raw name when we
  // have one (a teammate's message — untrimmed, only its initial is), else the
  // solo "You" (already-translated) for the viewer's own messages — used for
  // both the image alt and the fallback tile's accessible name.
  const label = trimmedName
    ? name!
    : name == null
      ? t('ide.chat.you', undefined, { defaultValue: 'You' })
      : ''
  // Named author with no renderable avatar → an initial-letter tile ("T" for
  // Test), never the generic glyph and NEVER someone else's picture.
  const initial = trimmedName.charAt(0).toUpperCase()

  const visual = src ? (
    <img
      className={!onClick && children == null ? cm.cn(className) || undefined : undefined}
      src={src}
      alt={label}
      data-mol-id="chat-user-avatar"
      // Rounded-square sizing / cropping the ClassMap cannot express. A solid,
      // VISIBLE primary-tinted backdrop so a transparent PNG (or the pre-load gap)
      // shows a real tile — `surfaceSecondary` matched the chat surface exactly and
      // read as transparent (P3-02). The tint is a one-off color-mix the ClassMap
      // can't express, so it's inline.
      style={{
        width: size,
        height: size,
        borderRadius: 6,
        objectFit: 'cover',
        flexShrink: 0,
        background:
          'color-mix(in srgb, var(--mol-color-primary, #6366f1) 18%, var(--mol-color-surface, #f4f4f4))',
      }}
    />
  ) : (
    <span
      className={!onClick ? cm.cn(className) || undefined : undefined}
      // A solid, VISIBLE primary-tinted rounded-square tile with the person glyph in
      // the primary color — `surfaceSecondary` matched the chat surface exactly and
      // read as transparent (P3-02). The tint can't be a ClassMap class, so bg + glyph
      // color are inline.
      data-mol-id="chat-user-avatar"
      // A glyph with no name to announce (a whitespace-only author name) is
      // decorative chrome: no image role, no label — axe `role-img-alt`.
      aria-hidden={label ? undefined : true}
      role={label ? 'img' : undefined}
      aria-label={label || undefined}
      style={{
        width: size,
        height: size,
        borderRadius: 6,
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
        background:
          'color-mix(in srgb, var(--mol-color-primary, #6366f1) 18%, var(--mol-color-surface, #f4f4f4))',
        color: 'var(--mol-color-primary, #6366f1)',
      }}
    >
      {initial ? (
        <span
          aria-hidden="true"
          style={{ fontSize: Math.round(size * 0.45), fontWeight: 600, lineHeight: 1 }}
        >
          {initial}
        </span>
      ) : (
        <Icon name="user" size={Math.round(size * 0.6)} aria-hidden="true" />
      )}
      {!onClick && children}
    </span>
  )

  // Non-interactive (the default) — render the bare visual, unchanged.
  if (!onClick) {
    if (src && children != null)
      return (
        <span className={cm.cn(className) || undefined}>
          {visual}
          {children}
        </span>
      )
    return visual
  }

  // Interactive — wrap in a real button so it's keyboard-focusable and
  // screen-reader-labelled. The ring is a hover/focus affordance (a property the
  // ClassMap doesn't manage for this one-off rounded-square control), tinted with the
  // primary theme token (no hardcoded hex). Native focus styling is preserved.
  return (
    <button
      type="button"
      onClick={onClick}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onFocus={() => setHover(true)}
      onBlur={() => setHover(false)}
      data-mol-id="chat-user-avatar-button"
      aria-label={t('ide.chat.viewProfile', undefined, { defaultValue: 'View profile' })}
      className={cm.cn(cm.touchTargetCompact, className)}
      /* mol-bespoke-button: an AVATAR button — the control is the picture, and
         its rounded-square crop plus the 1px hover/focus ring (primary theme
         token, always present as transparent so hovering never shifts layout)
         are things cm.button() has no opinion about. Its coarse hit floor now
         comes from the ClassMap; it had none at all. */
      style={{
        padding: 0,
        margin: 0,
        background: 'transparent',
        borderRadius: 6,
        display: 'inline-flex',
        flexShrink: 0,
        cursor: 'pointer',
        lineHeight: 0,
        boxSizing: 'border-box',
        // 1px border affordance on hover/focus. A transparent 1px border is always
        // present so hovering never shifts layout; on hover it takes a clear color
        // (the primary token, which reads well against the tinted avatar tile).
        border: hover ? '1px solid var(--mol-color-primary, #6366f1)' : '1px solid transparent',
        transition: 'box-shadow 100ms',
      }}
    >
      {visual}
      {children}
    </button>
  )
}

UserAvatar.displayName = 'UserAvatar'
