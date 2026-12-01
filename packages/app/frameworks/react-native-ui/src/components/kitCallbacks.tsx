/**
 * Keeps the native kit's eventless field callbacks on both renderers.
 *
 * @module
 */

import {
  type FC,
  forwardRef,
  type ForwardRefExoticComponent,
  type RefAttributes,
  useId,
  useState,
} from 'react'
import type { TextInput } from 'react-native'

import { useTranslation } from '@molecule/app-react'
import type { createKit } from '@molecule/app-react-ui-kit-components'
import type { AlertProps, ElementHandle, TabsProps } from '@molecule/app-ui'

import type { CheckboxProps, SelectProps, SwitchProps, TextareaProps } from '../types.js'

/** Preserve explicit descriptions alongside the message rendered by the shared field. */
function useFieldAccessibility(
  props: SelectProps | TextareaProps,
): Pick<SelectProps, 'id' | 'aria-invalid' | 'aria-describedby'> {
  const instance = useId()
  const id =
    props.id || (!props.label && !props.error && !props.hint ? props.name : undefined) || instance
  const message = props.error ? `${id}-error` : props.hint ? `${id}-hint` : undefined
  return {
    id,
    'aria-invalid': !!props.error || (props['aria-invalid'] ?? false),
    'aria-describedby': [props['aria-describedby'], message].filter(Boolean).join(' ') || undefined,
  }
}

/**
 * Adapts components to the native kit's eventless public props.
 * @param kit - The shared kit bound to the current renderer's hosts.
 * @param device - Whether the picker starts with the native placeholder.
 * @returns The native kit's eventless components.
 */
export function bindNativeCallbacks(
  kit: ReturnType<typeof createKit>,
  device = false,
): {
  Alert: FC<AlertProps & { live?: boolean }>
  Checkbox: FC<CheckboxProps>
  Switch: FC<SwitchProps>
  Select: FC<SelectProps>
  Tabs: ForwardRefExoticComponent<TabsProps<string> & RefAttributes<ElementHandle>>
  Textarea: ForwardRefExoticComponent<TextareaProps & RefAttributes<TextInput>>
} {
  const Alert: FC<AlertProps & { live?: boolean }> = ({ onDismiss, ...props }) => (
    <kit.Alert {...props} onDismiss={onDismiss ? () => onDismiss() : undefined} />
  )

  const Checkbox: FC<CheckboxProps> = ({
    onChange: _onChange,
    onClick: _onClick,
    onFocus: _onFocus,
    onBlur: _onBlur,
    ...props
  }) => <kit.Checkbox {...props} />

  const Switch: FC<SwitchProps> = ({
    onChange: _onChange,
    onClick: _onClick,
    onFocus: _onFocus,
    onBlur: _onBlur,
    ...props
  }) => <kit.Switch {...props} />

  const Select: FC<SelectProps> = ({
    onChange: _onChange,
    onClick: _onClick,
    placeholder,
    ...props
  }) => {
    const { t } = useTranslation()
    const accessibility = useFieldAccessibility(props)
    const usePlaceholder = device && !props.clearable && !props.multiple
    return (
      <kit.Select
        {...props}
        {...accessibility}
        placeholder={
          placeholder ??
          (usePlaceholder
            ? t('ui.select.placeholder', undefined, { defaultValue: 'Select…' })
            : undefined)
        }
        defaultValue={usePlaceholder || (device && placeholder) ? '' : undefined}
      />
    )
  }

  const Textarea = forwardRef<TextInput, TextareaProps>(function Textarea(
    { onChange: _onChange, onInput: _onInput, onFocus, onBlur, ...props },
    ref,
  ) {
    const accessibility = useFieldAccessibility(props)
    return (
      <kit.Textarea
        {...props}
        {...accessibility}
        ref={ref}
        onFocus={onFocus ? () => onFocus() : undefined}
        onBlur={onBlur ? () => onBlur() : undefined}
      />
    )
  })
  const Tabs = forwardRef<ElementHandle, TabsProps<string>>(function Tabs(
    { items, defaultValue, value, onChange, ...props },
    ref,
  ) {
    const [selected, setSelected] = useState(
      () => defaultValue ?? items.find((item) => !item.disabled)?.value,
    )
    const active = value ?? selected
    const enabled =
      items.find((item) => item.value === active && !item.disabled) ??
      items.find((item) => !item.disabled)
    return (
      <kit.Tabs
        {...props}
        ref={ref}
        value={enabled?.value}
        items={items.map((item) => (item.content === 0 ? { ...item, content: '0' } : item))}
        onChange={(next) => {
          if (value === undefined) setSelected(next)
          onChange?.(next)
        }}
      />
    )
  })
  return { Alert, Checkbox, Switch, Select, Tabs, Textarea }
}
