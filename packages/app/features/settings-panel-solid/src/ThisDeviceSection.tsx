/**
 * The this-device section.
 *
 * @module
 */

import type { JSX } from 'solid-js'

import { useDevice, useTranslation } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'
import { Flex } from '@molecule/app-ui-solid'

import { SettingsSection } from './SettingsSection.jsx'
import type { ThisDeviceSectionProps } from './types.js'

/**
 * "This device" detail strip — OS, browser, online/offline.
 *
 * Reads everything from `@molecule/app-device` through the `useDevice` hook
 * (`deviceInfo` and `isOnline()`), so the bonded device provider decides what
 * it shows. No side effects, no app-specific state.
 *
 * @param props - Component props.
 * @returns The this-device settings section.
 */
export function ThisDeviceSection(props: ThisDeviceSectionProps = {}): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  const { deviceInfo, isOnline } = useDevice()
  const platform = (): string =>
    deviceInfo.os.name || t('settings.unknown', undefined, { defaultValue: 'Unknown' })
  const browser = (): string =>
    deviceInfo.browser.name || t('settings.unknown', undefined, { defaultValue: 'Unknown' })
  // The provider call must sit INSIDE the accessor: a ternary condition in
  // JSX children is memoized by Solid's compiler, which would cache the
  // provider call and stop re-reading it on re-renders (React re-reads it
  // on every render).
  const network = (): string =>
    isOnline()
      ? t('settings.online', undefined, { defaultValue: 'Online' })
      : t('settings.offline', undefined, { defaultValue: 'Offline' })
  return (
    <SettingsSection
      title={t('settings.thisDevice', undefined, { defaultValue: 'This Device' })}
      className={props.className}
      dataMolId={props.dataMolId}
      variant={props.variant}
      collapsible={props.collapsible}
      defaultOpen={props.defaultOpen}
      open={props.open}
      onOpenChange={props.onOpenChange}
      summary={props.summary ?? `${platform()} · ${browser()} · ${network()}`}
    >
      <dl class={cm.cn(cm.stack(1), cm.textSize('sm'))}>
        <Flex justify="between">
          <dt class={cm.textMuted}>
            {t('settings.platform', undefined, { defaultValue: 'Platform' })}
          </dt>
          <dd>{platform()}</dd>
        </Flex>
        <Flex justify="between">
          <dt class={cm.textMuted}>
            {t('settings.browser', undefined, { defaultValue: 'Browser' })}
          </dt>
          <dd>{browser()}</dd>
        </Flex>
        <Flex justify="between">
          <dt class={cm.textMuted}>
            {t('settings.network', undefined, { defaultValue: 'Network' })}
          </dt>
          <dd>{network()}</dd>
        </Flex>
      </dl>
      {props.children}
    </SettingsSection>
  )
}
