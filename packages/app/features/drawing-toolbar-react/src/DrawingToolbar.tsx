import type { JSX, ReactNode } from 'react'

import { useTranslation } from '@molecule/app-react'
import { getClassMap } from '@molecule/app-ui'
import { Button } from '@molecule/app-ui-react'
import { Box } from '@molecule/app-ui-react/elements'

/** A single drawing tool entry rendered as a toolbar button. */
export interface DrawingTool {
  id: string
  label: string
  icon?: ReactNode
}

/** Props for {@link DrawingToolbar}. */
export interface DrawingToolbarProps {
  /** Tools to render. */
  tools: DrawingTool[]
  /** Currently selected tool id. */
  selectedId: string
  /** Called when the user picks a tool. */
  onSelect: (id: string) => void
  /** Optional extra controls (color picker, stroke width). */
  extras?: ReactNode
  /** Layout — default `'horizontal'`. Set `'vertical'` for left-rail toolbars. */
  orientation?: 'horizontal' | 'vertical'
  /** Extra classes. */
  className?: string
  /** Extra controls rendered after the tool buttons. */
  children?: ReactNode
}

const DEFAULT_TOOLS: DrawingTool[] = [
  { id: 'select', label: 'Select', icon: '↖' },
  { id: 'rectangle', label: 'Rectangle', icon: '▭' },
  { id: 'ellipse', label: 'Ellipse', icon: '◯' },
  { id: 'arrow', label: 'Arrow', icon: '→' },
  { id: 'text', label: 'Text', icon: 'T' },
  { id: 'sticky', label: 'Sticky', icon: '🗒' },
  { id: 'pen', label: 'Pen', icon: '✎' },
  { id: 'eraser', label: 'Eraser', icon: '⌫' },
]

/**
 * Whiteboard / canvas / annotation tool selector. Defaults to a
 * standard set of tools (select, rectangle, ellipse, arrow, text,
 * sticky, pen, eraser) but apps can pass any list.
 * @param props - Component props (see {@link DrawingToolbarProps}).
 */
export function DrawingToolbar({
  tools = DEFAULT_TOOLS,
  selectedId,
  onSelect,
  extras,
  orientation = 'horizontal',
  className,
  children,
}: DrawingToolbarProps): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  return (
    <Box
      as="div"
      className={cm.cn(
        orientation === 'vertical' ? cm.stack(1 as const) : cm.flex({ align: 'center', gap: 'xs' }),
        className,
      )}
      role="toolbar"
      aria-label={t('drawingToolbar.label', {}, { defaultValue: 'Drawing tools' })}
    >
      {tools.map((tl) => (
        <Button
          key={tl.id}
          variant={tl.id === selectedId ? 'solid' : 'ghost'}
          color={tl.id === selectedId ? 'primary' : undefined}
          size="sm"
          onClick={() => onSelect(tl.id)}
          aria-pressed={tl.id === selectedId}
          aria-label={tl.label}
          title={tl.label}
        >
          {tl.icon ?? tl.label[0]}
        </Button>
      ))}
      {extras}
      {children}
    </Box>
  )
}
