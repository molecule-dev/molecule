/**
 * The appearance section.
 *
 * @module
 */

import type { JSX } from 'solid-js'

import { useTheme, useTranslation } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'
import { Flex, Switch } from '@molecule/app-ui-solid'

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

  return (
    <section
      class={props.className ? cm.cn(props.className) : undefined}
      data-mol-id={props.dataMolId}
    >
      <h3 class={cm.cn(cm.sectionHeading, cm.sp('mb', 3))}>
        {t('settings.appearance', undefined, { defaultValue: 'Appearance' })}
      </h3>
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
    </section>
  )
}
