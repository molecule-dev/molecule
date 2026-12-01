/**
 * Modal component for React Native.
 *
 * @module
 */

import { type ReactElement, useRef } from 'react'
import { View } from 'react-native'

import { type ElementHandle, getClassMap } from '@molecule/app-ui'

import { Box } from '../elements/Box.js'
import { OverlayBackdrop, OverlayPortal, useOverlayLayer } from '../platform/index.js'
import type { ModalProps } from '../types.js'
import { ModalBody } from './ModalBody.js'

/** Presents a device dialog with Back, accessibility Escape and restored focus. */
export function Modal(props: ModalProps): ReactElement {
  const {
    open,
    onClose,
    closeOnEscape = true,
    closeOnOverlayClick = true,
    initialFocus,
    title,
    size = 'md',
    className,
    testId,
  } = props
  const cm = getClassMap()
  const surface = useRef<ElementHandle>(null)
  const layer = useOverlayLayer({
    open,
    kind: 'modal',
    surface,
    dismissKey: closeOnEscape,
    dismissBackdrop: closeOnOverlayClick,
    onDismiss: onClose,
    focus: { trap: true, initial: initialFocus, restore: 'opener' },
  })
  return (
    <OverlayPortal layer={layer} presentation="host" server="inline">
      {open && (
        <OverlayBackdrop layer={layer} role="presentation" className={cm.dialogOverlay}>
          <View className={cm.cn(cm.dialogWrapper, cm.pointerEventsAuto)} pointerEvents="box-none">
            <Box
              as="div"
              role="dialog"
              aria-modal
              aria-label={props['aria-label'] ?? title}
              tabIndex={-1}
              ref={surface}
              className={cm.cn(cm.modal({ size }), className)}
              data-testid={testId}
            >
              <ModalBody {...props} />
            </Box>
          </View>
        </OverlayBackdrop>
      )}
    </OverlayPortal>
  )
}
