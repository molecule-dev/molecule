/**
 * Form components.
 *
 * @module
 */

import React, {
  forwardRef,
  type ForwardRefExoticComponent,
  type PropsWithoutRef,
  type RefAttributes,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react'

import { useTranslation } from '@molecule/app-react'
import type {
  AriaBoolean,
  ElementRole,
  FormEntries,
  FormSubmitMeta,
  KitEvent,
} from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'
import { Box, Fieldset, FormArea, Text } from '@molecule/app-ui-react/elements'

import type { FormFieldProps, FormProps } from '../types.js'
import { describedBy } from '../utilities/fieldAttributes.js'
import { rootProps } from '../utilities/rootProps.js'
import { formSubmitErrorMessages } from './formSubmitError.js'

// Web bundlers and Metro substitute this at build time.
declare const process: { env: { NODE_ENV?: string } }

/** Props for the React form, including a failure managed by an external form controller. */
export interface ReactFormProps extends FormProps {
  /** A rejected submission, for example useForm().formState.submitError. */
  submitError?: unknown
}

/**
 * Form component for both JS-validated forms and native HTML forms.
 *
 * - **JS-validated forms:** pass `noValidate` and `onFormSubmit={(data, meta) => ...}` so
 *   custom per-field validation runs uniformly on every submit button (including secondary
 *   submitters such as Save Draft vs Publish, read from `meta?.submitter` or `data`).
 *   `Form` awaits async handlers, disables its fieldset while pending, and renders rejected
 *   submissions as an accessible `role="alert"` error list while keeping entered values in
 *   place for retry.
 * - **Native HTML forms:** omit `noValidate`, `onFormSubmit`, and `onSubmit` (using `action`
 *   and `method`) to preserve native browser validation and form submission.
 */
export const Form: ForwardRefExoticComponent<
  PropsWithoutRef<ReactFormProps> & RefAttributes<HTMLFormElement>
> = forwardRef<HTMLFormElement, ReactFormProps>((props, ref) => {
  const {
    children,
    onFormSubmit,
    submitting,
    submitError,
    className,
    style,
    testId,
    onSubmit,
    action,
    method,
    noValidate,
    ...rest
  } = props
  const cm = getClassMap()
  const { t } = useTranslation()
  const [failure, setFailure] = useState<{ error: unknown } | null>(null)
  const [pending, setPending] = useState(false)
  const attempt = useRef(0)
  useEffect(
    () => () => {
      attempt.current++
    },
    [],
  )
  const handleSubmit = async (
    e: KitEvent,
    entries: FormEntries,
    meta?: FormSubmitMeta,
  ): Promise<void> => {
    if (!onFormSubmit && !onSubmit) return
    const current = ++attempt.current
    setFailure(null)
    setPending(true)
    try {
      const submissions: Promise<void>[] = []
      const call = (handler: () => void | Promise<void>): void => {
        try {
          submissions.push(Promise.resolve(handler()))
        } catch (error) {
          submissions.push(Promise.reject(error))
        }
      }
      if (onFormSubmit) {
        e.preventDefault()
        const data = Object.fromEntries(entries)
        if (process.env.NODE_ENV !== 'production' && Object.keys(data).length < entries.length) {
          console.error(
            'Form.onFormSubmit received repeated field names and keeps only their last values. Use FormArea.onSubmit for repeated entries.',
          )
        }
        call(() => (meta ? onFormSubmit(data, meta) : onFormSubmit(data)))
      }
      // Call both handlers before yielding: the native event's currentTarget is still valid.
      call(() => onSubmit?.(e))
      await Promise.all(submissions)
    } catch (error) {
      if (attempt.current === current) setFailure({ error })
    } finally {
      if (attempt.current === current) setPending(false)
    }
  }
  const error = Object.hasOwn(props, 'submitError')
    ? submitError === undefined
      ? null
      : { error: submitError }
    : failure
  const messages = error
    ? formSubmitErrorMessages(
        error.error,
        t('ui.form.submitError', undefined, {
          defaultValue: 'Unable to submit. Please try again.',
        }),
      )
    : []

  return (
    <FormArea
      as="form"
      ref={ref}
      className={className}
      webStyle={style}
      data-testid={testId}
      action={action}
      method={method}
      noValidate={noValidate}
      onSubmit={onFormSubmit || onSubmit ? handleSubmit : undefined}
      {...rootProps(rest)}
    >
      {messages.length > 0 && (
        <Box as="ul" role="alert" className={cm.formError}>
          {messages.map((message, index) => (
            <Box as="li" key={index}>
              {message}
            </Box>
          ))}
        </Box>
      )}
      <Fieldset as="fieldset" disabled={submitting || pending} className={cm.formFieldsetContents}>
        {children}
      </Fieldset>
    </FormArea>
  )
})

Form.displayName = 'Form'

/** Connect a single control, including one inside a fragment or a layout element. */
function connectField(
  child: React.ReactNode,
  generatedId: string,
  labelTarget: string,
  message: string | undefined,
  invalid: boolean,
): { content: React.ReactNode; controlId: string } {
  if (!React.isValidElement<Record<string, unknown>>(child)) {
    return { content: child, controlId: labelTarget }
  }
  const { type, props } = child
  if (type === React.Fragment || (typeof type === 'string' && !labelable.has(type))) {
    if (!React.isValidElement(props.children)) return { content: child, controlId: labelTarget }
    const nested = connectField(props.children, generatedId, labelTarget, message, invalid)
    return { ...nested, content: React.cloneElement(child, {}, nested.content) }
  }
  const controlId = typeof props.id === 'string' && props.id ? props.id : generatedId
  const external = props['aria-describedby']
  return {
    controlId,
    content: React.cloneElement(child, {
      id: controlId,
      ...(message
        ? {
            'aria-describedby': describedBy(
              typeof external === 'string' ? external : undefined,
              message,
            ),
          }
        : {}),
      ...(invalid ? { 'aria-invalid': true } : {}),
    }),
  }
}

const labelable = new Set(['button', 'input', 'meter', 'output', 'progress', 'select', 'textarea'])

/**
 * Form field wrapper component.
 */
export const FormField: ForwardRefExoticComponent<
  PropsWithoutRef<FormFieldProps> & RefAttributes<HTMLDivElement>
> = forwardRef<HTMLDivElement, FormFieldProps>(
  ({ children, label, name, error, hint, required, className, style, testId, ...rest }, ref) => {
    const cm = getClassMap()
    const generatedId = useId()
    const errorId = `${generatedId}-field-error`
    const hintId = `${generatedId}-field-hint`
    const message = error ? errorId : hint ? hintId : undefined

    const { controlId, content } = connectField(
      children,
      generatedId,
      name || generatedId,
      message,
      !!error,
    )

    return (
      <Box
        as="div"
        ref={ref}
        className={cm.cn(cm.inputWrapper, cm.sp('mb', 4), className)}
        webStyle={style}
        data-testid={testId}
        {...rootProps(rest)}
      >
        {label && (
          <Text
            as="label"
            htmlFor={controlId}
            className={cm.cn(cm.label({ required: !!required }), cm.labelBlock)}
          >
            {label}
          </Text>
        )}
        {content}
        {error && (
          <Text as="p" id={errorId} className={cm.formError}>
            {error}
          </Text>
        )}
        {hint && !error && (
          <Text as="p" id={hintId} className={cm.formHint}>
            {hint}
          </Text>
        )}
      </Box>
    )
  },
)

FormField.displayName = 'FormField'

/**
 * Label component.
 *
 * It takes a label element's React attributes and renders the renderer-neutral label element.
 * `role` and `aria-invalid` take the types that element takes (the ones every kit component's
 * props declare); the other attributes reach the element as given.
 */
export const Label: ForwardRefExoticComponent<
  PropsWithoutRef<
    Omit<React.LabelHTMLAttributes<HTMLLabelElement>, 'role' | 'aria-invalid'> & {
      /** The accessibility role (a listed role). */
      role?: ElementRole
      /** Whether the labelled value is invalid. */
      'aria-invalid'?: AriaBoolean
      /** Whether the label marks the field as required. */
      required?: boolean
    }
  > &
    RefAttributes<HTMLLabelElement>
> = forwardRef<
  HTMLLabelElement,
  Omit<React.LabelHTMLAttributes<HTMLLabelElement>, 'role' | 'aria-invalid'> & {
    /** The accessibility role (a listed role). */
    role?: ElementRole
    /** Whether the labelled value is invalid. */
    'aria-invalid'?: AriaBoolean
    /** Whether the label marks the field as required. */
    required?: boolean
  }
>(({ children, required, className, style, ...props }, ref) => {
  const cm = getClassMap()

  return (
    <Text
      as="label"
      ref={ref}
      className={cm.cn(cm.label({ required: !!required }), className)}
      // A caller's React style as the element's web style (the kit's CSS type has an index
      // signature React's lacks); no style stays `undefined`.
      webStyle={style ? { ...style } : undefined}
      {...props}
    >
      {children}
    </Text>
  )
})

Label.displayName = 'Label'
