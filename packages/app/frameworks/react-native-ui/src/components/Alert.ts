import { createElement, type ReactElement } from 'react'

import { isReactNode } from '@molecule/app-react-ui-kit-components/helpers'
import type { AlertProps } from '@molecule/app-ui'

import { useAnnouncement } from '../platform/announcement.js'
import { controls } from './kit.js'

/** Announces the alert at its effective priority on a device. */
export function Alert(props: AlertProps & { live?: boolean }): ReactElement {
  const role = props.role ?? (props.live === false ? 'status' : 'alert')
  useAnnouncement([props.title, isReactNode(props.children) ? props.children : undefined], {
    ...props,
    role,
  })
  return createElement(controls.Alert, { ...props, 'aria-live': undefined })
}
