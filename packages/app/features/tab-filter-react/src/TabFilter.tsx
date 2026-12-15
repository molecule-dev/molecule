import type { ReactElement, ReactNode } from 'react'

import { getClassMap } from '@molecule/app-ui'
import { Box, Pressable, Text } from '@molecule/app-ui-react/elements'

/** Shape of a single tab entry passed to {@link TabFilter}. */
export interface TabFilterTab {
  /** Unique id / state key. */
  id: string
  /** Display label. */
  label: ReactNode
  /** Optional leading icon. */
  icon?: ReactNode
  /** Optional count badge (e.g. number of items matching this filter). */
  count?: number
  /** When true, the tab renders disabled. */
  disabled?: boolean
}

/** Props for the {@link TabFilter} component. */
export interface TabFilterProps {
  /** Tabs to render. */
  tabs: TabFilterTab[]
  /** Persistent collection/default view, retained even when tabs contains only the active filter. */
  defaultTab?: TabFilterTab
  /** Currently active tab id. */
  activeId: string
  /** Called when an enabled tab is clicked. */
  onChange: (id: string) => void
  /** Whether to allow the row to scroll horizontally. Defaults to true. */
  scrollable?: boolean
  /**
   * When `true` (default), draws filled-pill backgrounds matching the
   * polished flagship apps: active = `bg-primary text-on-primary`,
   * inactive = `bg-surface-container-low hover:bg-surface-container`.
   * Pass `false` for the older bare-text-only style (no background).
   */
  filled?: boolean
  /** Optional custom content rendered inside the tablist. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
}

/**
 * Horizontal pill-style tab row used as a segmented filter. Different
 * from `<Tabs>` from `@molecule/app-ui-react` in surfacing inline count
 * badges per tab and scrolling horizontally on overflow.
 *
 * Typical uses: "All (42) | Open (8) | Closed (34)", activity-type
 * filters, comment-thread filters, status switchers.
 * @param props - Component props (see {@link TabFilterProps}).
 */
export function TabFilter({
  tabs,
  defaultTab,
  activeId,
  onChange,
  scrollable = true,
  filled = true,
  children,
  className,
}: TabFilterProps): ReactElement {
  const cm = getClassMap()
  const visibleTabs = defaultTab
    ? [defaultTab, ...tabs.filter((tab) => tab.id !== defaultTab.id)]
    : tabs
  const tabButtons = visibleTabs.map((t) => {
    const active = t.id === activeId
    return (
      <Pressable
        as="button"
        key={t.id}
        type="button"
        role="tab"
        aria-selected={active}
        // `tabsTrigger` resolves its selected styling from `data-state`,
        // so the pill's fill/hover comes from the design system rather
        // than from hand-written classes.
        data-state={active ? 'active' : 'inactive'}
        data-mol-id={`tab-filter-${t.id}`}
        disabled={t.disabled}
        onClick={() => onChange(t.id)}
        className={cm.cn(
          cm.tabsTrigger({
            variant: filled ? 'solid-rounded' : 'soft-rounded',
            size: 'md',
          }),
          active ? cm.fontWeight('semibold') : cm.fontWeight('medium'),
          cm.touchTargetCompact,
        )}
      >
        {/* Inner row owns the gap — `tabsTrigger` is already `inline-flex`,
            so a second display utility on the button would fight it. */}
        <Box as="span" className={cm.flex({ align: 'center', gap: 'xs' })}>
          {t.icon}
          <Box as="span">{t.label}</Box>
          {t.count !== undefined && (
            <Text as="span" className={cm.cn(cm.textSize('xs'), cm.fontWeight('medium'))}>
              ({t.count.toLocaleString()})
            </Text>
          )}
        </Box>
      </Pressable>
    )
  })
  return (
    <Box
      as="div"
      role="tablist"
      className={cm.cn(cm.flex({ align: 'center', gap: 'xs' }), className)}
      webStyle={scrollable ? { overflowX: 'auto', whiteSpace: 'nowrap' } : undefined}
    >
      {children !== undefined && children !== null ? (
        <>
          {tabButtons}
          {children}
        </>
      ) : (
        tabButtons
      )}
    </Box>
  )
}
