/**
 * Form components for React Native.
 *
 * @module
 */

import React, { cloneElement, isValidElement, useId } from 'react'
import { Platform, Text, View } from 'react-native'

import type { BaseProps } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'

import { splitClasses, wrapStrings } from '../elements/inherited.js'
import { useLabelText } from '../elements/labels.js'
import type { FormFieldProps, FormProps } from '../types.js'

interface FieldControl {
  id?: string
  'aria-label'?: string
  'aria-labelledby'?: string
  'aria-describedby'?: string
  'aria-invalid'?: boolean
  accessibilityHint?: string
}

/** Local label props (not exported from `@molecule/app-ui`). */
interface LabelProps extends BaseProps {
  children?: React.ReactNode
  required?: boolean
}

/**
 * Renders a Form component.
 *
 * In React Native there is no `<form>` element. This is a View wrapper
 * that provides consistent spacing.
 * @param root0 - Component props.
 * @param root0.children - Form content.
 * @param root0.onSubmit - Submit handler (unused in RN).
 * @param root0.className - CSS class name override.
 * @param root0.testId - Test identifier.
 * @returns The rendered Form element.
 */
export const Form: React.FC<FormProps> = ({ children, onSubmit: _onSubmit, className, testId }) => {
  const cm = getClassMap()
  return (
    <View className={cm.cn(cm.formFieldset, className)} testID={testId}>
      {children}
    </View>
  )
}

/**
 * Renders a FormField component.
 * @param root0 - Component props.
 * @param root0.children - Field input content.
 * @param root0.label - Field label text.
 * @param root0.error - Error message.
 * @param root0.hint - Hint text.
 * @param root0.required - Whether required.
 * @param root0.className - CSS class name override.
 * @returns The rendered FormField element.
 */
export const FormField: React.FC<FormFieldProps> = ({
  children,
  label,
  error,
  hint,
  required,
  className,
}) => {
  const cm = getClassMap()
  const classes = cm.cn(cm.inputWrapper, cm.sp('mb', 4), className)
  const text = splitClasses(classes, '').text
  const instance = useId()
  const labelId = `${instance}-label`
  const messageId = `${instance}-message`
  const message = error || hint
  useLabelText(labelId, label)
  useLabelText(messageId, message)
  const child =
    isValidElement<FieldControl>(children) && children.type !== React.Fragment ? children : null
  const content = child
    ? cloneElement(child, {
        id: child.props.id || instance,
        'aria-labelledby':
          [child.props['aria-labelledby'], label && labelId].filter(Boolean).join(' ') || undefined,
        'aria-describedby':
          [child.props['aria-describedby'], message && messageId].filter(Boolean).join(' ') ||
          undefined,
        'aria-invalid': error ? true : child.props['aria-invalid'],
        ...(Platform.OS !== 'web' && {
          'aria-label': child.props['aria-label'] ?? label,
          accessibilityHint:
            [child.props.accessibilityHint, message].filter(Boolean).join(', ') || undefined,
        }),
      })
    : children
  return (
    <View className={classes}>
      {!!label && (
        <Text
          nativeID={labelId}
          className={cm.cn(cm.label({ required: !!required }), cm.labelBlock)}
        >
          {label}
        </Text>
      )}
      {wrapStrings(content, text)}
      {!!message && (
        <Text nativeID={messageId} className={error ? cm.formError : cm.formHint}>
          {message}
        </Text>
      )}
    </View>
  )
}

/**
 * Renders a Label component.
 * @param root0 - Component props.
 * @param root0.children - Label content.
 * @param root0.required - Whether required.
 * @param root0.className - CSS class name override.
 * @returns The rendered Label element.
 */
export const Label: React.FC<LabelProps> = ({ children, required, className }) => {
  const cm = getClassMap()
  return <Text className={cm.cn(cm.label({ required: !!required }), className)}>{children}</Text>
}
