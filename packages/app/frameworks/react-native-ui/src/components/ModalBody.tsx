import type { ReactElement } from 'react'
import { Pressable, ScrollView, Text, View } from 'react-native'

import { useTranslation } from '@molecule/app-react'
import { getClassMap } from '@molecule/app-ui'

import { wrapStrings } from '../elements/inherited.js'
import type { ModalProps } from '../types.js'

/** The header, scrollable content and optional footer on both renderers. */
export function ModalBody({
  title,
  children,
  footer,
  onClose,
  closeLabel,
  showCloseButton = true,
}: ModalProps): ReactElement {
  const { t } = useTranslation()
  const cm = getClassMap()
  return (
    <>
      <View className={cm.dialogHeader}>
        {!!title && <Text className={cm.dialogTitle}>{title}</Text>}
        {showCloseButton && (
          <Pressable
            className={cm.dialogClose}
            onPress={onClose}
            role="button"
            aria-label={closeLabel ?? t('ui.modal.close', undefined, { defaultValue: 'Close' })}
          >
            <Text>{t('ui.icon.close', undefined, { defaultValue: '✕' })}</Text>
          </Pressable>
        )}
      </View>
      <ScrollView className={cm.dialogBody}>{wrapStrings(children, '')}</ScrollView>
      {!!footer && <View className={cm.dialogFooter}>{wrapStrings(footer, '')}</View>}
    </>
  )
}
