/**
 * Textarea component.
 *
 * @module
 */

import { forwardRef, useId } from 'react'

import type { ElementHandle, TextareaProps } from '@molecule/app-ui'
import { fieldLayout, getClassMap } from '@molecule/app-ui'

import type { KitComponent, KitHosts } from '../hosts.js'
import { rootProps } from '../utilities/rootProps.js'

/**
 * Textarea component.
 */
export function createTextarea(
  hosts: Pick<KitHosts, 'Box' | 'Text' | 'TextField'>,
): KitComponent<TextareaProps> {
  const { Box, Text, TextField } = hosts
  const Textarea = forwardRef<ElementHandle, TextareaProps>(
    (
      {
        size = 'md',
        align,
        label,
        labelPosition = 'inside',
        error,
        hint,
        autoResize,
        minRows = 3,
        maxRows,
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
        rows,
        onChange,
        onValueChange,
        onFocus,
        onBlur,
        ...rest
      },
      ref,
    ) => {
      const cm = getClassMap()
      // A column around the optional outside label, the control row and the message, so the
      // control's margin moves the control on every renderer (the same layout in every framework's kit).
      const field = fieldLayout(cm)
      // Fall back to a generated id so label htmlFor / aria-describedby never
      // point at `undefined-error` (which also collides across multiple
      // id-less textareas on the same page).
      const generatedId = useId()
      const textareaId = id || name || generatedId
      const isInsideLabel = !!label && labelPosition !== 'outside'
      const isOutsideLabel = !!label && labelPosition === 'outside'

      const textareaClasses = cm.cn(
        cm.textarea({ error: !!error, size, align, hasLabel: isInsideLabel }),
        className,
      )

      return (
        <Box as="div" className={field.root}>
          {isOutsideLabel && (
            <Text
              as="label"
              htmlFor={textareaId}
              className={cm.cn(cm.label({ required: !!required }), cm.labelBlock)}
            >
              {label}
            </Text>
          )}
          <Box as="div" className={field.inner}>
            <TextField
              as="textarea"
              ref={ref}
              id={textareaId}
              name={name}
              value={value}
              defaultValue={defaultValue}
              placeholder={placeholder}
              disabled={disabled}
              required={required}
              rows={rows || minRows}
              aria-invalid={!!error}
              aria-describedby={
                error ? `${textareaId}-error` : hint ? `${textareaId}-hint` : undefined
              }
              className={textareaClasses}
              webStyle={autoResize ? { resize: 'none', ...style } : style}
              autoGrow={autoResize ? { minRows, maxRows } : undefined}
              data-testid={testId}
              onChange={onChange}
              onValueChange={onValueChange}
              onFocus={onFocus}
              onBlur={onBlur}
              {...rootProps(rest)}
            />
            {isInsideLabel && (
              <Text
                as="label"
                htmlFor={textareaId}
                className={cm.fieldLabelInside({ size, required: !!required, error: !!error })}
              >
                {label}
              </Text>
            )}
          </Box>
          {error && (
            <Text as="p" id={`${textareaId}-error`} className={cm.formError}>
              {error}
            </Text>
          )}
          {hint && !error && (
            <Text as="p" id={`${textareaId}-hint`} className={cm.formHint}>
              {hint}
            </Text>
          )}
        </Box>
      )
    },
  )

  Textarea.displayName = 'Textarea'
  return Textarea
}
