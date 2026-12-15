import type { ReactElement, ReactNode } from 'react'

import { useTranslation } from '@molecule/app-react'
import { getClassMap } from '@molecule/app-ui'
import { Button } from '@molecule/app-ui-react'
import { Box, Text } from '@molecule/app-ui-react/elements'

/** Descriptor for a single action button rendered inside BulkActionToolbar. */
export interface BulkAction {
  id: string
  label: ReactNode
  icon?: ReactNode
  onClick: () => void
  destructive?: boolean
  disabled?: boolean
}

/** Props for {@link BulkActionToolbar}. */
export interface BulkActionToolbarProps {
  /** Selection count — toolbar hides when 0. */
  count: number
  /** Action buttons. */
  actions: BulkAction[]
  /** Called when "Clear selection" is clicked. */
  onClearSelection?: () => void
  /** Position — `'sticky-bottom'` (default), `'sticky-top'`, or `'inline'`. */
  position?: 'sticky-bottom' | 'sticky-top' | 'inline'
  /** Extra classes. */
  className?: string
  /** Optional custom children rendered inside the toolbar actions row. */
  children?: ReactNode
}

/**
 * Selection-aware bulk action bar — appears when the user has selected
 * one or more rows, shows the count + a row of action buttons + a
 * "Clear selection" link.
 * @param props - Component props (see {@link BulkActionToolbarProps}).
 */
export function BulkActionToolbar({
  count,
  actions,
  onClearSelection,
  position = 'sticky-bottom',
  className,
  children,
}: BulkActionToolbarProps): ReactElement | null {
  const cm = getClassMap()
  const { t } = useTranslation()
  const toolbarLabel = t('bulkActions.aria.toolbar', {}, { defaultValue: 'Bulk actions' })
  if (count <= 0) return null
  const stickyStyle =
    position === 'sticky-bottom'
      ? { position: 'sticky', bottom: 16, zIndex: 30 }
      : position === 'sticky-top'
        ? { position: 'sticky', top: 16, zIndex: 30 }
        : undefined
  return (
    <Box
      as="div"
      role="region"
      aria-label={toolbarLabel}
      className={cm.cn(
        cm.flex({ align: 'center', justify: 'between', gap: 'md' }),
        cm.sp('px', 3),
        cm.sp('py', 2),
        className,
      )}
      webStyle={stickyStyle}
    >
      <Text as="span" className={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'))}>
        {t('bulkActions.selected', { count }, { defaultValue: '{{count}} selected' })}
      </Text>
      <Box as="div" className={cm.flex({ align: 'center', gap: 'sm' })}>
        {actions.map((a) => (
          <Button
            key={a.id}
            variant={a.destructive ? 'solid' : 'ghost'}
            color={a.destructive ? 'error' : undefined}
            size="sm"
            onClick={a.onClick}
            disabled={a.disabled}
          >
            {a.icon}
            {a.label && <Box as="span">{a.label}</Box>}
          </Button>
        ))}
        {children}
        {onClearSelection && (
          <Button variant="ghost" size="sm" onClick={onClearSelection}>
            {t('bulkActions.clear', {}, { defaultValue: 'Clear' })}
          </Button>
        )}
      </Box>
    </Box>
  )
}
