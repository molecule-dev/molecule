/**
 * Vue "This device" detail strip: the current device's OS, browser and
 * online/offline state.
 *
 * Vue counterpart of `@molecule/app-settings-panel-react`'s
 * `ThisDeviceSection` — the same DOM, callbacks and service calls.
 *
 * @module
 */

import { computed, defineComponent, h, type PropType, type VNodeChild } from 'vue'

import { getClassMap } from '@molecule/app-ui'
import { Flex } from '@molecule/app-ui-vue'
import { toChildArray, useDevice, useTranslation } from '@molecule/app-vue'

import { SettingsSection } from './SettingsSection.js'

/**
 * "This device" detail strip — OS, browser, online/offline.
 *
 * Reads everything from `@molecule/app-device` through the `useDevice`
 * composable (`deviceInfo` and `isOnline()`), so the bonded device provider
 * decides what it shows. No side effects, no app-specific state.
 *
 * @returns The this-device section component.
 */
export const ThisDeviceSection = defineComponent({
  name: 'ThisDeviceSection',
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
    const { t, locale } = useTranslation()
    const { deviceInfo, isOnline } = useDevice()
    // React reads `isOnline()` during every render. The locale key makes this
    // re-run exactly when the rendered output can change: the binding's mount
    // reconciliation re-reads the SAME locale (the computed keeps its cached
    // answer, so no second provider call), while a locale switch re-runs it.
    const online = computed(() => {
      void locale.value
      return isOnline()
    })

    /** Renders one label/value row of the detail list. */
    const row = (label: string, value: string): VNodeChild =>
      h(Flex, { justify: 'between' }, () => [
        h('dt', { class: cm.textMuted }, [label]),
        h('dd', [value]),
      ])

    return (): VNodeChild => {
      const platform =
        deviceInfo.os.name || t('settings.unknown', undefined, { defaultValue: 'Unknown' })
      const browser =
        deviceInfo.browser.name || t('settings.unknown', undefined, { defaultValue: 'Unknown' })
      const network = online.value
        ? t('settings.online', undefined, { defaultValue: 'Online' })
        : t('settings.offline', undefined, { defaultValue: 'Offline' })

      return h(
        SettingsSection,
        {
          title: t('settings.thisDevice', undefined, { defaultValue: 'This Device' }),
          className: props.className,
          dataMolId: props.dataMolId,
          variant: props.variant,
          collapsible: props.collapsible,
          defaultOpen: props.defaultOpen,
          open: props.open,
          onOpenChange: props.onOpenChange,
          summary: props.summary ?? `${platform} · ${browser} · ${network}`,
        },
        {
          default: () => [
            h('dl', { class: cm.cn(cm.stack(1), cm.textSize('sm')) }, [
              row(t('settings.platform', undefined, { defaultValue: 'Platform' }), platform),
              row(t('settings.browser', undefined, { defaultValue: 'Browser' }), browser),
              row(t('settings.network', undefined, { defaultValue: 'Network' }), network),
            ]),
            ...toChildArray(slots.default ? slots.default() : props.children),
          ],
        },
      )
    }
  },
})
