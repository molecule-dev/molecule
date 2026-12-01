import type { ReactElement } from 'react'
import { Modal, Pressable, View } from 'react-native'

import { getClassMap } from '@molecule/app-ui'

import type { ModalProps } from '../types.js'
import { ModalBody } from './ModalBody.js'

/** RN Web supplies the dialog role, Escape handling, focus trap and focus restoration. */
export function WebModal(props: ModalProps): ReactElement {
  const {
    open,
    size = 'md',
    title,
    className,
    onClose,
    testId,
    closeOnEscape = true,
    closeOnOverlayClick = true,
  } = props
  const cm = getClassMap()
  return (
    <Modal
      visible={open}
      transparent
      animationType="fade"
      aria-label={props['aria-label'] ?? title}
      onRequestClose={closeOnEscape ? onClose : undefined}
      testID={testId}
    >
      <Pressable
        className={cm.dialogOverlay}
        onPress={closeOnOverlayClick ? onClose : undefined}
        accessibilityRole="none"
      >
        <View className={cm.cn(cm.dialogWrapper, cm.pointerEventsAuto)}>
          <Pressable
            className={cm.cn(cm.modal({ size }), className)}
            onPress={(event) => event.stopPropagation()}
          >
            <ModalBody {...props} />
          </Pressable>
        </View>
      </Pressable>
    </Modal>
  )
}
