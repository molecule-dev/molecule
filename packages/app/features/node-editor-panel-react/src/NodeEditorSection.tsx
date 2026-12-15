/**
 * Labeled section inside the properties panel. Label is rendered in the
 * canonical 11px uppercase-tracking-widest style used by the
 * ai-chatbot-builder properties panel.
 *
 * @module
 */

import type { JSX, ReactNode } from 'react'

import { getClassMap } from '@molecule/app-ui'
import { Box, Text } from '@molecule/app-ui-react/elements'

/** Props for {@link NodeEditorSection}. */
export interface NodeEditorSectionProps {
  label: ReactNode
  children?: ReactNode
  /** Optional content rendered on the right side of the label row (value chip, numeric input). */
  trailing?: ReactNode
  /**
   * Id of the form control this label names (`<label for>`). Set it when the
   * section holds a single labelable control, so the control gets a name.
   */
  htmlFor?: string
  /** Stack gap between section header and children (default 3). */
  gap?: 1 | 2 | 3 | 4 | 5 | 6 | 8
  /** Extra classes merged onto the root wrapper. */
  className?: string
}

/** Labeled section. */
export function NodeEditorSection({
  label,
  children,
  trailing,
  htmlFor,
  gap = 3,
  className,
}: NodeEditorSectionProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="div" className={cm.cn(cm.stack(gap), className)}>
      <Box as="div" className={cm.flex({ justify: 'between', align: 'center' })}>
        <Text
          as="label"
          htmlFor={htmlFor}
          className={cm.cn(cm.fontWeight('bold'), cm.nodeEditorPanelSectionLabel)}
        >
          {label}
        </Text>
        {trailing ?? null}
      </Box>
      {children}
    </Box>
  )
}

export default NodeEditorSection
