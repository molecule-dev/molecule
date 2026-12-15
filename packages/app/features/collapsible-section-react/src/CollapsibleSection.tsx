import type { JSX, ReactNode } from 'react'
import { useState } from 'react'

import { useTranslation } from '@molecule/app-react'
import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { Box, Pressable, Text } from '@molecule/app-ui-react/elements'

/** Props for {@link CollapsibleSection}. */
export interface CollapsibleSectionProps {
  /** Section heading — rendered as an expand-toggle button. */
  title?: ReactNode
  /** Body to show when expanded, or composed children when legacy header props are omitted. */
  children?: ReactNode
  /** Controlled expansion — if omitted, the component owns state. */
  expanded?: boolean
  /** Initial expanded state when uncontrolled. Defaults to false. */
  defaultExpanded?: boolean
  /** Called when expansion state changes. */
  onExpandedChange?: (expanded: boolean) => void
  /** Optional badge / count shown in the header. */
  badge?: ReactNode
  /** Optional right-side actions. */
  actions?: ReactNode
  /** Heading level — affects rendered tag, defaults to 3. */
  level?: 2 | 3 | 4 | 5 | 6
  /**
   * Custom disclosure indicator node, or `null` to omit the default `▾`/`▸`
   * caret completely. Overridden by `renderIndicator` when both are provided.
   */
  indicator?: ReactNode | null
  /** Render function receiving the current expanded state to render a custom indicator. */
  renderIndicator?: (expanded: boolean) => ReactNode
  /**
   * When `true`, keeps children mounted inside the body wrapper even while
   * collapsed, toggling the HTML `hidden` attribute instead of unmounting.
   * Defaults to `false`.
   */
  keepMounted?: boolean
  /** Extra classes. */
  className?: string
}

/**
 * Expandable section with a clickable heading. Lighter-weight than
 * `<Accordion>` — renders a single toggle, not a group of panels.
 *
 * Typical uses: "Key concepts" in lesson pages, filter groups in a
 * sidebar, FAQ rows, disclosure in settings.
 * @param props - Component props (see {@link CollapsibleSectionProps}).
 */
export function CollapsibleSection({
  title: titleProp,
  children,
  expanded,
  defaultExpanded,
  onExpandedChange,
  badge: badgeProp,
  actions: actionsProp,
  level,
  indicator,
  renderIndicator,
  keepMounted,
  className,
}: CollapsibleSectionProps): JSX.Element {
  const title = slot(titleProp)
  const badge = slot(badgeProp)
  const actions = slot(actionsProp)
  const cm = getClassMap()
  const [internal, setInternal] = useState(defaultExpanded ?? false)
  const isOpen = expanded ?? internal
  /** Toggles expansion state, updating internal state when uncontrolled. */
  function toggle(): void {
    const next = !isOpen
    if (expanded === undefined) setInternal(next)
    onExpandedChange?.(next)
  }
  const Heading = `h${level ?? 3}` as 'h2' | 'h3' | 'h4' | 'h5' | 'h6'
  const isKeepMounted = keepMounted ?? false
  const hasLegacyHeader =
    typeof titleProp === 'string' ||
    title !== undefined ||
    badge !== undefined ||
    actions !== undefined ||
    indicator !== undefined ||
    renderIndicator !== undefined ||
    expanded !== undefined ||
    defaultExpanded !== undefined ||
    onExpandedChange !== undefined ||
    level !== undefined ||
    keepMounted !== undefined

  if (!hasLegacyHeader) {
    return (
      <Box as="section" className={cm.cn(cm.stack(2), className)}>
        {children}
      </Box>
    )
  }

  return (
    <Box as="section" className={cm.cn(cm.stack(2), className)}>
      <Text as={Heading}>
        {/* The header row is a container, not a button: a button may not
            contain other controls, and `actions` typically holds them. The
            toggle wraps the label; `actions` sits beside it, so a click there
            never reaches the toggle (no stopPropagation needed). */}
        <Box
          as="span"
          className={cm.cn(
            cm.flex({ align: 'center', justify: 'between', gap: 'sm' }),
            cm.w('full'),
            cm.textSize('sm'),
            cm.fontWeight('semibold'),
          )}
        >
          <Pressable
            as="button"
            type="button"
            onClick={toggle}
            aria-expanded={isOpen}
            /* mol-bespoke-button: section disclosure header — fills the header
               row up to actions with full-height hit area, not a CTA pill. */
            className={cm.cn(
              cm.flex({ align: 'center', gap: 'sm' }),
              cm.flex1,
              cm.sp('py', 2),
              cm.cursorPointer,
            )}
            webStyle={{ textAlign: 'left', background: 'transparent', border: 'none' }}
          >
            {renderIndicator ? (
              renderIndicator(isOpen)
            ) : indicator !== undefined ? (
              indicator
            ) : (
              <Text as="span" aria-hidden>
                {isOpen ? '▾' : '▸'}
              </Text>
            )}
            <Text as="span">{title}</Text>
            {badge}
          </Pressable>
          {actions && (
            <Box as="span" className={cm.cn(cm.shrink0)}>
              {actions}
            </Box>
          )}
        </Box>
      </Text>
      {(isOpen || isKeepMounted) && (
        <Box as="div" hidden={isKeepMounted && !isOpen ? true : undefined}>
          {children}
        </Box>
      )}
    </Box>
  )
}

/** Props for {@link ShowMore}. */
export interface ShowMoreProps {
  /** Items before truncation. */
  children: ReactNode[]
  /** Number to show initially. Defaults to 3. */
  initialCount?: number
  /** i18n key for the "Show more" label — receives `{ remaining }`. */
  moreKey?: string
  /** i18n key for the "Show less" label. */
  lessKey?: string
  /** Extra classes. */
  className?: string
}

/**
 * "Show N more" / "Show less" toggle. Simpler than `<CollapsibleSection>`
 * when you just want to truncate a long list.
 * @param props - Component props (see {@link CollapsibleSectionProps}).
 */
export function ShowMore({
  children,
  initialCount = 3,
  moreKey = 'showMore.more',
  lessKey = 'showMore.less',
  className,
}: ShowMoreProps): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const visible = expanded ? children : children.slice(0, initialCount)
  const remaining = Math.max(0, children.length - initialCount)
  return (
    <Box as="div" className={cm.cn(cm.stack(2), className)}>
      {visible}
      {remaining > 0 && (
        <Pressable
          as="button"
          type="button"
          onClick={() => setExpanded((x) => !x)}
          className={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'), cm.link)}
        >
          {expanded
            ? t(lessKey, {}, { defaultValue: 'Show less' })
            : t(moreKey, { remaining }, { defaultValue: `Show ${remaining} more` })}
        </Pressable>
      )}
    </Box>
  )
}
