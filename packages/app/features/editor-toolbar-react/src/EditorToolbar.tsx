import { Fragment, isValidElement, type JSX, type ReactNode } from 'react'

import { getClassMap } from '@molecule/app-ui'
import { Button } from '@molecule/app-ui-react'
import { Anchor, Box, Text } from '@molecule/app-ui-react/elements'

/** A single action item rendered as a button (or linked button) in the toolbar. */
export interface ToolbarAction {
  id: string
  label: ReactNode
  icon?: ReactNode
  onClick?: () => void
  href?: string
  disabled?: boolean
  /** Visual variant (defaults to `'ghost'`). */
  variant?: 'solid' | 'outline' | 'ghost' | 'link'
  /** Optional color variant for emphasis. */
  color?: 'primary' | 'secondary' | 'success' | 'warning' | 'error' | 'info'
}

/** Props for {@link EditorToolbar}. */
export interface EditorToolbarProps {
  /**
   * Document title. Already rendered inside an `<h1>` (`<Text as="h1">`) by
   * {@link EditorToolbar}, so pass plain text or inline content only: NEVER
   * wrap `title` in another `<h1>`, and avoid duplicating page `<h1>` elements
   * elsewhere in the editor view. There is no `titleClassName` prop; to style
   * the `<h1>` element directly, compose via `children` with
   * `<EditorToolbarTitle className={...}>` (omitting legacy props).
   */
  title?: ReactNode
  /** Optional version / status badge next to the title. */
  badge?: ReactNode
  /** Primary actions (e.g. Save, Publish) rendered on the right. */
  primaryActions?: ToolbarAction[]
  /** Secondary icon-only actions (theme, settings, help). */
  secondaryActions?: ToolbarAction[]
  /** Optional leading slot (back button, breadcrumb). */
  leading?: ReactNode
  /** Sticky top (defaults to `true`). */
  sticky?: boolean
  /** Composable children (e.g. `<EditorToolbarGroup>`, `<EditorToolbarTitle>`, `<EditorToolbarActions>`). */
  children?: ReactNode
  /** Extra classes applied to the outer toolbar container (not the `<h1>` title; use `<EditorToolbarTitle className={...}>` for title styling). */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link EditorToolbarGroup}. */
export interface EditorToolbarGroupProps {
  /** Group content (e.g. back button, `<EditorToolbarTitle>`, status badge). */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link EditorToolbarTitle}. */
export interface EditorToolbarTitleProps {
  /** Heading content already rendered inside an `<h1>` (`<Text as="h1">`). Pass plain text or inline content, never a nested `<h1>`. */
  children?: ReactNode
  /** Extra classes merged onto the `<h1>` heading element. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link EditorToolbarActions}. */
export interface EditorToolbarActionsProps {
  /** Action buttons or controls. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/**
 * Checks whether a React node renders meaningful content.
 *
 * @param node - The node to inspect.
 * @returns True when the node renders content.
 */
function hasNode(node: ReactNode): boolean {
  if (node === null || node === undefined || typeof node === 'boolean' || node === '') return false
  if (Array.isArray(node)) return node.some(hasNode)
  if (isValidElement(node) && node.type === Fragment) {
    return hasNode((node.props as { children?: ReactNode }).children)
  }
  return true
}

/**
 * Horizontal cluster for composing a toolbar's leading/title/badge items.
 *
 * @param props - Component props (see {@link EditorToolbarGroupProps}).
 */
export function EditorToolbarGroup({
  children,
  className,
  dataMolId,
}: EditorToolbarGroupProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      data-mol-id={dataMolId}
      className={cm.cn(cm.flex({ align: 'center', gap: 'sm' }), className)}
    >
      {children}
    </Box>
  )
}

/**
 * Document title heading (`<h1>`) for composing an {@link EditorToolbar}.
 *
 * @param props - Component props (see {@link EditorToolbarTitleProps}).
 */
export function EditorToolbarTitle({
  children,
  className,
  dataMolId,
}: EditorToolbarTitleProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text
      as="h1"
      data-mol-id={dataMolId}
      className={cm.cn(cm.textSize('base'), cm.fontWeight('semibold'), className)}
    >
      {children}
    </Text>
  )
}

/**
 * Actions cluster for composing an {@link EditorToolbar}'s right-side controls.
 *
 * @param props - Component props (see {@link EditorToolbarActionsProps}).
 */
export function EditorToolbarActions({
  children,
  className,
  dataMolId,
}: EditorToolbarActionsProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      data-mol-id={dataMolId}
      className={cm.cn(cm.flex({ align: 'center', gap: 'sm' }), className)}
    >
      {children}
    </Box>
  )
}

/**
 * Renders a single toolbar action as a Button, optionally wrapped in an anchor.
 * @param a
 * @param key
 */
function renderAction(a: ToolbarAction, key: string): JSX.Element {
  const btn = (
    <Button
      key={key}
      variant={a.variant ?? 'ghost'}
      color={a.color}
      onClick={a.onClick}
      disabled={a.disabled}
    >
      {a.icon}
      {a.label && <Box as="span">{a.label}</Box>}
    </Button>
  )
  return a.href ? (
    <Anchor key={key} href={a.href}>
      {btn}
    </Anchor>
  ) : (
    btn
  )
}

/**
 * Editor-page top toolbar: title (rendered inside an `<h1>`) + optional
 * version/status badge + primary actions (Save, Publish, Test) + secondary
 * icon actions.
 *
 * Pair with `<EditorLayout>` from `@molecule/app-editor-layout-react` as
 * the `topBar` slot.
 * @param props - Component props (see {@link EditorToolbarProps}).
 */
export function EditorToolbar({
  title,
  badge,
  primaryActions = [],
  secondaryActions = [],
  leading,
  sticky = true,
  children,
  className,
  dataMolId,
}: EditorToolbarProps): JSX.Element {
  const cm = getClassMap()
  const hasChildren = hasNode(children)
  const hasLegacy =
    hasNode(title) ||
    hasNode(leading) ||
    hasNode(badge) ||
    primaryActions.length > 0 ||
    secondaryActions.length > 0
  const showLegacy = hasLegacy || !hasChildren
  return (
    <Box
      as="div"
      data-mol-id={dataMolId}
      className={cm.cn(
        cm.flex({ align: 'center', justify: 'between', gap: 'md', wrap: 'wrap' }),
        cm.sp('px', 4),
        cm.sp('py', 2),
        className,
      )}
      webStyle={sticky ? { position: 'sticky', top: 0, zIndex: 10 } : undefined}
    >
      {showLegacy && (
        <>
          <Box as="div" className={cm.flex({ align: 'center', gap: 'sm' })}>
            {leading}
            <Text as="h1" className={cm.cn(cm.textSize('base'), cm.fontWeight('semibold'))}>
              {title}
            </Text>
            {badge}
          </Box>
          <Box as="div" className={cm.flex({ align: 'center', gap: 'sm' })}>
            {primaryActions.map((a) => renderAction(a, `p-${a.id}`))}
            {secondaryActions.length > 0 && primaryActions.length > 0 && (
              <Box
                as="span"
                aria-hidden
                webStyle={{ width: 1, height: 24, opacity: 0.2, background: 'currentColor' }}
              />
            )}
            {secondaryActions.map((a) => renderAction(a, `s-${a.id}`))}
          </Box>
        </>
      )}
      {hasChildren ? children : null}
    </Box>
  )
}
