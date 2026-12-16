/**
 * Input component for React Native.
 *
 * @module
 */

import React, { forwardRef, useCallback, useId } from 'react'
import { Platform, Pressable, Text, TextInput, View } from 'react-native'

import { useTranslation } from '@molecule/app-react'
import { getClassMap } from '@molecule/app-ui'

import { useReferencedLabelText } from '../elements/labels.js'
import type { InputProps } from '../types.js'

/**
 * Text input component.
 */
export const Input = forwardRef<TextInput, InputProps>(
  (
    {
      label,
      labelPosition = 'inside',
      error,
      hint,
      size = 'md',
      align,
      leftElement,
      rightElement,
      clearable,
      clearLabel,
      onClear,
      className,
      style,
      testId,
      disabled,
      type,
      placeholder,
      value,
      onValueChange,
      onFocus,
      onBlur,
      required,
      id,
      name,
      'aria-label': accessibleName,
      'aria-labelledby': labelledBy,
      'aria-describedby': describedBy,
      'aria-invalid': invalid,
    },
    ref,
  ) => {
    const { t } = useTranslation()
    const instance = useId()
    const labelId = `${instance}-label`
    const messageId = `${instance}-message`
    const message = error || hint
    const externalHint = useReferencedLabelText(describedBy)
    const externalName = useReferencedLabelText(labelledBy)
    const cm = getClassMap()
    const isInsideLabel = !!label && labelPosition !== 'outside'
    const isOutsideLabel = !!label && labelPosition === 'outside'
    const inputClasses = cm.cn(
      cm.input({ error: !!error, size, align, hasLabel: isInsideLabel }),
      !!leftElement && cm.inputPadLeft,
      !!(rightElement || clearable) && cm.inputPadRight,
      className,
    )

    const handleClear = useCallback(() => {
      onClear?.()
      onValueChange?.('')
    }, [onClear, onValueChange])

    const secureTextEntry = type === 'password'
    const keyboardType =
      type === 'email'
        ? 'email-address'
        : type === 'number' || type === 'tel'
          ? 'numeric'
          : type === 'url'
            ? 'url'
            : 'default'

    return (
      <View className={cm.inputWrapper}>
        {isOutsideLabel && (
          <Text
            nativeID={labelId}
            className={cm.cn(cm.labelBlock, cm.label({ required: !!required }))}
          >
            {label}
          </Text>
        )}
        <View className={cm.inputInner}>
          {!!leftElement && (
            <View className={cm.cn(cm.inputLeftElement, isInsideLabel && cm.inputAdornmentLabeled)}>
              {leftElement}
            </View>
          )}
          <TextInput
            ref={ref}
            className={inputClasses}
            style={style}
            testID={testId}
            editable={!disabled}
            placeholder={placeholder}
            value={value === undefined ? undefined : String(value)}
            onChangeText={onValueChange}
            onFocus={onFocus ? () => onFocus() : undefined}
            onBlur={onBlur ? () => onBlur() : undefined}
            secureTextEntry={secureTextEntry}
            keyboardType={keyboardType}
            id={id || (!label && !message ? name : undefined) || instance}
            aria-label={accessibleName ?? externalName ?? label}
            aria-labelledby={[labelledBy, label && labelId].filter(Boolean).join(' ') || undefined}
            {...(Platform.OS === 'web'
              ? {
                  'aria-describedby':
                    [describedBy, message && messageId].filter(Boolean).join(' ') || undefined,
                  'aria-invalid': !!error || invalid,
                }
              : {
                  accessibilityHint:
                    [
                      externalHint,
                      message,
                      (error || invalid) &&
                        t('ui.a11y.invalid', undefined, { defaultValue: 'Invalid value' }),
                    ]
                      .filter(Boolean)
                      .join(', ') || undefined,
                })}
          />
          {isInsideLabel && (
            <Text
              nativeID={labelId}
              pointerEvents="none"
              className={cm.cn(
                cm.fieldLabelInside({ size, required: !!required, error: !!error }),
                !!leftElement && cm.inputPadLeft,
                !!(rightElement || clearable) && cm.inputPadRight,
              )}
            >
              {label}
            </Text>
          )}
          {clearable && !!value && (
            <Pressable
              className={cm.inputClearButton}
              onPress={handleClear}
              disabled={disabled}
              accessibilityRole="button"
              accessibilityLabel={
                clearLabel ?? t('ui.input.clear', undefined, { defaultValue: 'Clear' })
              }
            >
              <Text>{t('ui.icon.close', undefined, { defaultValue: '✕' })}</Text>
            </Pressable>
          )}
          {!!rightElement && !clearable && (
            <View
              className={cm.cn(cm.inputRightElement, isInsideLabel && cm.inputAdornmentLabeled)}
            >
              {rightElement}
            </View>
          )}
        </View>
        {!!message && (
          <Text nativeID={messageId} className={error ? cm.formError : cm.formHint}>
            {message}
          </Text>
        )}
      </View>
    )
  },
)
