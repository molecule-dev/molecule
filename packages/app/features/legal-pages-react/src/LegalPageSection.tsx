import type { JSX, ReactNode } from 'react'

import type { SpacingScale } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'
import { Box, Text } from '@molecule/app-ui-react/elements'

/** Props for {@link LegalPageSection}. */
export interface LegalPageSectionProps {
  /** Rendered heading text. */
  title: ReactNode
  /** Section body — one or more paragraphs. */
  children: ReactNode
  /** Stack gap between heading and body (ClassMap `stack()`). Defaults to 2. */
  stackGap?: SpacingScale
  /** Extra classes merged onto the root `<section>` element. */
  className?: string
}

/**
 * One sub-section of a legal page (`h2` + body) styled for use inside
 * `<LegalPageLayout>`.
 * @param props - Component props (see {@link LegalPageSectionProps}).
 */
export function LegalPageSection({
  title,
  children,
  stackGap = 2,
  className,
}: LegalPageSectionProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="section" className={cm.cn(cm.stack(stackGap), className)}>
      <Text as="h2" className={cm.cn(cm.textSize('xl'), cm.fontWeight('semibold'))}>
        {title}
      </Text>
      {children}
    </Box>
  )
}
