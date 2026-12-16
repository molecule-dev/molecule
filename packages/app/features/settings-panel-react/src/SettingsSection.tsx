import type { JSX, ReactNode } from 'react'

import { getClassMap } from '@molecule/app-ui'
import { Box, Text } from '@molecule/app-ui-react/elements'

/** Props for {@link SettingsSection}. */
export interface SettingsSectionProps {
  /** Optional section heading. */
  title?: string
  /** Optional id for the heading element; also wired as `aria-labelledby` on the section. */
  headingId?: string
  /** Optional descriptive text below the heading. */
  description?: string
  /** The custom settings controls and content. */
  children?: ReactNode
  /** Classes applied to the section. */
  className?: string
  /** Identifies the section for automation. */
  dataMolId?: string
}

/**
 * Displays custom settings alongside the built-in settings sections.
 *
 * @param props - Optional heading, description, content and styling.
 * @returns The custom settings section.
 */
export function SettingsSection({
  title,
  headingId,
  description,
  children,
  className,
  dataMolId,
}: SettingsSectionProps = {}): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="section"
      className={cm.cn(className) || undefined}
      aria-labelledby={title && headingId ? headingId : undefined}
      data-mol-id={dataMolId}
    >
      {title ? (
        <Text as="h3" id={headingId} className={cm.cn(cm.sectionHeading, cm.sp('mb', 3))}>
          {title}
        </Text>
      ) : null}
      {description ? (
        <Text as="p" className={cm.cn(cm.textSize('sm'), cm.textMuted, cm.sp('mb', 3))}>
          {description}
        </Text>
      ) : null}
      {children}
    </Box>
  )
}
