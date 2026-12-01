import { type ReactNode, useEffect, useRef } from 'react'
import { AccessibilityInfo, Platform } from 'react-native'

import type { AriaAttributes, ElementRole } from '@molecule/app-ui'

import { labelText } from '../elements/labels.js'

/** Announces new visible alert or status text once using the device's screen reader. */
export function useAnnouncement(
  content: ReactNode,
  props: AriaAttributes & { hidden?: boolean; role?: ElementRole },
): void {
  const text = props['aria-label'] ?? labelText(content)
  const urgency =
    props['aria-live'] ??
    (props.role === 'alert'
      ? 'assertive'
      : props.role === 'status' || props.role === 'log'
        ? 'polite'
        : 'off')
  const hidden = props.hidden || props['aria-hidden'] === true || props['aria-hidden'] === 'true'
  const last = useRef('')
  useEffect(() => {
    if (Platform.OS === 'web') return
    if (!text || hidden || urgency === 'off') {
      last.current = ''
      return
    }
    if (last.current === text) return
    last.current = text
    if (Platform.OS === 'ios')
      AccessibilityInfo.announceForAccessibilityWithOptions(text, { queue: urgency === 'polite' })
    else AccessibilityInfo.announceForAccessibility(text)
  }, [text, urgency, hidden])
}
