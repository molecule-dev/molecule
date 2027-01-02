/**
 * Input component.
 *
 * @module
 */

import {
  forwardRef,
  type ForwardRefExoticComponent,
  type PropsWithoutRef,
  type RefAttributes,
} from 'react'

import { useTranslation } from '@molecule/app-react'
import { slot } from '@molecule/app-react/render'
import type { MouseEventHandler } from '@molecule/app-ui'
import { fieldLayout, getClassMap } from '@molecule/app-ui'
import { Box, Pressable, Text, TextField } from '@molecule/app-ui-react/elements'

import type { InputProps } from '../types.js'
import { useFieldAttributes } from '../utilities/fieldAttributes.js'
import { renderIcon } from '../utilities/renderIcon.js'
import { rootProps } from '../utilities/rootProps.js'

/**
 * Input component.
 */
export const Input: ForwardRefExoticComponent<
  PropsWithoutRef<InputProps> & RefAttributes<HTMLInputElement>
> = forwardRef<HTMLInputElement, InputProps>(
  (
    {
      type = 'text',
      size = 'md',
      align,
      label,
      labelPosition = 'inside',
      error,
      hint,
      leftElement: leftElementProp,
      rightElement: rightElementProp,
      clearable,
      onClear,
      clearLabel,
      className,
      style,
      testId,
      disabled,
      required,
      value,
      defaultValue,
      placeholder,
      name,
      id,
      onChange,
      onValueChange,
      onFocus,
      onBlur,
      ...rest
    },
    ref,
  ) => {
    const leftElement = slot(leftElementProp)
    const rightElement = slot(rightElementProp)
    const { t } = useTranslation()
    const cm = getClassMap()
    // A column around the optional outside label, the control's row and the message, so the
    // control's margin moves the control on every renderer (the same layout in every framework's kit).
    const field = fieldLayout(cm)
    // Fall back to a generated id so label htmlFor / aria-describedby never
    // point at `undefined-error` (which also collides across multiple
    // id-less inputs on the same page).
    const attributes = useFieldAttributes({ ...rest, id, name, label, error, hint })
    const inputId = attributes.id
    const isInsideLabel = !!label && labelPosition !== 'outside'
    const isOutsideLabel = !!label && labelPosition === 'outside'

    const inputClasses = cm.cn(
      cm.input({ error: !!error, size, align, hasLabel: isInsideLabel }),
      !!leftElement && cm.inputPadLeft,
      !!(rightElement || clearable) && cm.inputPadRight,
      className,
    )

    return (
      <Box as="div" className={field.root}>
        {isOutsideLabel && (
          <Text
            as="label"
            htmlFor={inputId}
            className={cm.cn(cm.label({ required: !!required }), cm.labelBlock)}
          >
            {label}
          </Text>
        )}
        <Box as="div" className={field.inner}>
          {!!leftElement && (
            <Box
              as="div"
              className={cm.cn(cm.inputLeftElement, isInsideLabel && cm.inputAdornmentLabeled)}
            >
              {leftElement}
            </Box>
          )}
          <TextField
            as="input"
            ref={ref}
            type={type}
            name={name}
            value={fieldText(value)}
            defaultValue={fieldText(defaultValue)}
            placeholder={placeholder}
            disabled={disabled}
            required={required}
            className={inputClasses}
            webStyle={style}
            data-testid={testId}
            onChange={onChange}
            onValueChange={onValueChange}
            onFocus={onFocus}
            onBlur={onBlur}
            {...rootProps(rest)}
            {...attributes}
          />
          {isInsideLabel && (
            <Text
              as="label"
              htmlFor={inputId}
              className={cm.cn(
                cm.fieldLabelInside({ size, required: !!required, error: !!error }),
                !!leftElement && cm.inputPadLeft,
                !!(rightElement || clearable) && cm.inputPadRight,
              )}
            >
              {label}
            </Text>
          )}
          {(rightElement || (clearable && value)) && (
            <Box
              as="div"
              className={cm.cn(cm.inputRightElement, isInsideLabel && cm.inputAdornmentLabeled)}
            >
              {clearable && value ? (
                <Pressable
                  as="button"
                  type="button"
                  disabled={disabled}
                  onClick={(event) => {
                    const onClearClick: MouseEventHandler | undefined = onClear
                    onClearClick?.(event)
                    onValueChange?.('')
                  }}
                  className={cm.inputClearButton}
                  aria-label={
                    clearLabel ?? t('ui.input.clear', undefined, { defaultValue: 'Clear' })
                  }
                >
                  {renderIcon('x-mark', cm.iconSm)}
                </Pressable>
              ) : (
                <Box as="span" className={cm.textMuted}>
                  {rightElement}
                </Box>
              )}
            </Box>
          )}
        </Box>
        {error && (
          <Text as="p" id={`${inputId}-error`} className={cm.formError}>
            {error}
          </Text>
        )}
        {hint && !error && (
          <Text as="p" id={`${inputId}-hint`} className={cm.formHint}>
            {hint}
          </Text>
        )}
      </Box>
    )
  },
)

/**
 * An input's value as the text its field holds (a number or a list reads as the DOM writes it).
 *
 * @param value - The value.
 * @returns The text, or `undefined` for none.
 */
function fieldText(value: InputProps['value']): string | undefined {
  return value === undefined ? undefined : String(value)
}

Input.displayName = 'Input'
