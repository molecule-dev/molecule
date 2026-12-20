import type { JSX, ReactNode } from 'react'

import { useTheme, useTranslation } from '@molecule/app-react'
import { getClassMap } from '@molecule/app-ui'
import { Flex, Switch } from '@molecule/app-ui-react'
import { Text } from '@molecule/app-ui-react/elements'

import { SettingsSection, type SettingsSectionCollapsibleProps } from './SettingsSection.js'

/** Props for {@link AppearanceSection}. */
export interface AppearanceSectionProps extends SettingsSectionCollapsibleProps {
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
  variant,
  collapsible,
  defaultOpen,
  open,
  onOpenChange,
  summary,
}: AppearanceSectionProps = {}): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  const { mode, toggleTheme } = useTheme()
  const autoSummary =
    summary ??
    (mode === 'dark'
      ? t('settings.darkMode', undefined, { defaultValue: 'Dark mode' })
      : t('status.off', undefined, { defaultValue: 'Off' }))

  return (
    <SettingsSection
      title={t('settings.appearance', undefined, { defaultValue: 'Appearance' })}
      className={className}
      dataMolId={dataMolId}
      variant={variant}
      collapsible={collapsible}
      defaultOpen={defaultOpen}
      open={open}
      onOpenChange={onOpenChange}
      summary={autoSummary}
    >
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
    </SettingsSection>
  )
}
