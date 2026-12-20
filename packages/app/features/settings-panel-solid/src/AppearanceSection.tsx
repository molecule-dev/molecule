/**
 * The appearance section.
 *
 * @module
 */

import type { JSX } from 'solid-js'

import { useTheme, useTranslation } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'
import { Flex, Switch } from '@molecule/app-ui-solid'

import { SettingsSection } from './SettingsSection.jsx'
import type { AppearanceSectionProps } from './types.js'

/**
 * Appearance section — dark-mode toggle wired to the theme bond.
 *
 * Apps that expose other appearance knobs (font size, density, etc.)
 * can either add more sub-components to this package or render their
 * own section in line with `<AppearanceSection>` via children.
 *
 * @param props - Component props.
 * @returns The appearance settings section.
 */
export function AppearanceSection(props: AppearanceSectionProps = {}): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  const { mode, toggleTheme } = useTheme()

  const autoSummary = (): string =>
    props.summary ??
    (mode() === 'dark'
      ? t('settings.darkMode', undefined, { defaultValue: 'Dark mode' })
      : t('status.off', undefined, { defaultValue: 'Off' }))

  return (
    <SettingsSection
      title={t('settings.appearance', undefined, { defaultValue: 'Appearance' })}
      className={props.className}
      dataMolId={props.dataMolId}
      variant={props.variant}
      collapsible={props.collapsible}
      defaultOpen={props.defaultOpen}
      open={props.open}
      onOpenChange={props.onOpenChange}
      summary={autoSummary()}
    >
      <Flex align="center" justify="between">
        <span class={cm.textSize('sm')}>
          {t('settings.darkMode', undefined, { defaultValue: 'Dark mode' })}
        </span>
        <Switch
          id="settings-theme-toggle"
          aria-label={t('theme.toggle', undefined, { defaultValue: 'Toggle theme' })}
          checked={mode() === 'dark'}
          onChange={() => toggleTheme()}
          size="sm"
        />
      </Flex>
      {props.children}
    </SettingsSection>
  )
}
