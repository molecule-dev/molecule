import type { JSX, ReactNode } from 'react'

import { useDevice, useTranslation } from '@molecule/app-react'
import { getClassMap } from '@molecule/app-ui'
import { Flex } from '@molecule/app-ui-react'
import { Box, Text } from '@molecule/app-ui-react/elements'

import { SettingsSection, type SettingsSectionCollapsibleProps } from './SettingsSection.js'

/** Props for {@link ThisDeviceSection}. */
export interface ThisDeviceSectionProps extends SettingsSectionCollapsibleProps {
  /** Optional `data-mol-id` attribute applied to the root section element. */
  dataMolId?: string
  /** Additional content displayed after the device details. */
  children?: ReactNode
  /** Classes applied to the section. */
  className?: string
}

/**
 * "This device" detail strip — OS, browser, online/offline.
 *
 * Reads everything from `@molecule/app-device` through the `useDevice` hook
 * (`deviceInfo` and `isOnline()`), so the bonded device provider decides what
 * it shows. No side effects, no app-specific state.
 */
export function ThisDeviceSection({
  dataMolId,
  children,
  className,
  variant,
  collapsible,
  defaultOpen,
  open,
  onOpenChange,
  summary,
}: ThisDeviceSectionProps = {}): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  const { deviceInfo, isOnline } = useDevice()
  const platform =
    deviceInfo.os.name || t('settings.unknown', undefined, { defaultValue: 'Unknown' })
  const browser =
    deviceInfo.browser.name || t('settings.unknown', undefined, { defaultValue: 'Unknown' })
  const network = isOnline()
    ? t('settings.online', undefined, { defaultValue: 'Online' })
    : t('settings.offline', undefined, { defaultValue: 'Offline' })
  return (
    <SettingsSection
      title={t('settings.thisDevice', undefined, { defaultValue: 'This Device' })}
      className={className}
      dataMolId={dataMolId}
      variant={variant}
      collapsible={collapsible}
      defaultOpen={defaultOpen}
      open={open}
      onOpenChange={onOpenChange}
      summary={summary ?? `${platform} · ${browser} · ${network}`}
    >
      <Box as="dl" className={cm.cn(cm.stack(1), cm.textSize('sm'))}>
        <Flex justify="between">
          <Text as="dt" className={cm.textMuted}>
            {t('settings.platform', undefined, { defaultValue: 'Platform' })}
          </Text>
          <Text as="dd">{platform}</Text>
        </Flex>
        <Flex justify="between">
          <Text as="dt" className={cm.textMuted}>
            {t('settings.browser', undefined, { defaultValue: 'Browser' })}
          </Text>
          <Text as="dd">{browser}</Text>
        </Flex>
        <Flex justify="between">
          <Text as="dt" className={cm.textMuted}>
            {t('settings.network', undefined, { defaultValue: 'Network' })}
          </Text>
          <Text as="dd">{network}</Text>
        </Flex>
      </Box>
      {children}
    </SettingsSection>
  )
}
