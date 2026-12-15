import { createElement, forwardRef, useState } from 'react'

import type {
  ReactKit,
  ReactSelectProps,
  ReactTabsProps,
} from '@molecule/app-react-ui-kit-components'
import type { ElementHandle, TextareaProps } from '@molecule/app-ui'

import { useFieldAttributes } from './fieldAttributes.js'

/** Binds the shared controls to the IDs, descriptions and selection owned by this adapter. */
export function accessibleKit(kit: ReactKit): ReactKit {
  const Select = forwardRef<ElementHandle, ReactSelectProps>((props, ref) =>
    createElement(kit.Select, { ...props, ...useFieldAttributes(props), ref }),
  )
  Select.displayName = 'Select'

  const Textarea = forwardRef<ElementHandle, TextareaProps>((props, ref) =>
    createElement(kit.Textarea, { ...props, ...useFieldAttributes(props), ref }),
  )
  Textarea.displayName = 'Textarea'

  const Tabs = forwardRef<ElementHandle, ReactTabsProps>(
    ({ items = [], value, defaultValue, onChange, ...props }, ref) => {
      const [selected, setSelected] = useState(
        () => defaultValue ?? items.find((item) => !item.disabled)?.value,
      )
      const requested = value ?? selected
      const active = items.some((item) => item.value === requested && !item.disabled)
        ? requested
        : items.find((item) => !item.disabled)?.value
      return createElement(kit.Tabs, {
        ...props,
        ref,
        value: active,
        // The shared renderer shows a panel for nonempty content. Zero is visible text.
        items: items.map((item) =>
          item.content === 0 || item.content === 0n ? { ...item, content: '0' } : item,
        ),
        onChange(next) {
          if (value === undefined) setSelected(next)
          onChange?.(next)
        },
      })
    },
  )
  Tabs.displayName = 'Tabs'
  return { ...kit, Select, Textarea, Tabs }
}
