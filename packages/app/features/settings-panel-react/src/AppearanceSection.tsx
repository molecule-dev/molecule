import type { JSX, ReactNode } from 'react'

import { useTheme, useTranslation } from '@molecule/app-react'
import { getClassMap } from '@molecule/app-ui'
import { Flex, Switch } from '@molecule/app-ui-react'
import { Box, Text } from '@molecule/app-ui-react/elements'

/** Props for {@link AppearanceSection}. */
export interface AppearanceSectionProps {
  /** Optional `data-mol-id` attribute applied to the root section element. */
  dataMolId?: string
  /** Additional preferences displayed after the theme toggle. */
  children?: ReactNode
  /** Classes applied to the section. */
  className?: string
}

/**
 * Appearance section — dark-mode toggle wired to the theme bond.
 *
 * @param props - Section content and styling.
 * @returns The appearance settings section.
 */
export function AppearanceSection({
  dataMolId,
  children,
  className,
}: AppearanceSectionProps = {}): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  const { mode, toggleTheme } = useTheme()

  return (
    <Box as="section" className={cm.cn(className) || undefined} data-mol-id={dataMolId}>
      <Text as="h3" className={cm.cn(cm.sectionHeading, cm.sp('mb', 3))}>
        {t('settings.appearance', undefined, { defaultValue: 'Appearance' })}
      </Text>
      <Flex align="center" justify="between">
        <Text as="span" className={cm.textSize('sm')}>
          {t('settings.darkMode', undefined, { defaultValue: 'Dark mode' })}
        </Text>
        <Switch
          id="settings-theme-toggle"
          aria-label={t('theme.toggle', undefined, { defaultValue: 'Toggle theme' })}
          checked={mode === 'dark'}
          onChange={() => toggleTheme()}
          size="sm"
        />
      </Flex>
      {children}
    </Box>
  )
}
