/**
 * Vue appearance section: the dark-mode switch wired to the theme bond.
 *
 * Vue counterpart of `@molecule/app-settings-panel-react`'s
 * `AppearanceSection` — the same DOM, callbacks and service calls.
 *
 * @module
 */

import { defineComponent, h, type PropType, type VNodeChild } from 'vue'

import { getClassMap } from '@molecule/app-ui'
import { Flex, Switch } from '@molecule/app-ui-vue'
import { toChildArray, useTheme, useTranslation } from '@molecule/app-vue'

import { SettingsSection } from './SettingsSection.js'

/**
 * Appearance section — dark-mode toggle wired to the theme bond.
 *
 * Apps that expose other appearance knobs (font size, density, etc.)
 * can either add more sub-components to this package or render their
 * own section in line with `<AppearanceSection>` via slots.
 *
 * @returns The appearance section component.
 */
export const AppearanceSection = defineComponent({
  name: 'AppearanceSection',
  props: {
    children: null,
    className: String,
    dataMolId: String,
    variant: { type: String as PropType<'card' | 'plain'>, default: undefined },
    collapsible: { type: Boolean, default: undefined },
    defaultOpen: { type: Boolean, default: undefined },
    open: { type: Boolean, default: undefined },
    onOpenChange: Function as PropType<(open: boolean) => void>,
    summary: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    const { t } = useTranslation()
    const { mode, toggleTheme } = useTheme()

    return (): VNodeChild => {
      const autoSummary =
        props.summary ??
        (mode.value === 'dark'
          ? t('settings.darkMode', undefined, { defaultValue: 'Dark mode' })
          : t('status.off', undefined, { defaultValue: 'Off' }))

      return h(
        SettingsSection,
        {
          title: t('settings.appearance', undefined, { defaultValue: 'Appearance' }),
          className: props.className,
          dataMolId: props.dataMolId,
          variant: props.variant,
          collapsible: props.collapsible,
          defaultOpen: props.defaultOpen,
          open: props.open,
          onOpenChange: props.onOpenChange,
          summary: autoSummary,
        },
        {
          default: () => [
            h(Flex, { align: 'center', justify: 'between' }, () => [
              h('span', { class: cm.textSize('sm') }, [
                t('settings.darkMode', undefined, { defaultValue: 'Dark mode' }),
              ]),
              h(Switch, {
                id: 'settings-theme-toggle',
                'aria-label': t('theme.toggle', undefined, { defaultValue: 'Toggle theme' }),
                checked: mode.value === 'dark',
                onChange: () => toggleTheme(),
                size: 'sm',
              }),
            ]),
            ...toChildArray(slots.default ? slots.default() : props.children),
          ],
        },
      )
    }
  },
})
