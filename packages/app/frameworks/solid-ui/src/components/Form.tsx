/**
 * Form components.
 *
 * @module
 */

import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  Index,
  type JSX,
  onCleanup,
  Show,
  splitProps,
} from 'solid-js'

import { resolveNode, useTranslation } from '@molecule/app-solid'
import type { FormSubmitMeta } from '@molecule/app-ui'
import { collectFormSubmission, getClassMap } from '@molecule/app-ui'

import type { FormFieldProps, FormProps } from '../types.js'
import { fieldDescription, reactDomProps, toStyleProps, type WithRef } from '../utilities/dom.js'
import { withDisplayName } from './displayName.js'
import { formSubmitErrorMessages } from './formSubmitError.js'

// Web bundlers substitute this at build time.
declare const process: { env: { NODE_ENV?: string } }

/** Props for the Solid form, including a failure managed by an external form controller. */
export interface SolidFormProps extends FormProps {
  /** A rejected submission, for example a form controller's `submitError`. */
  submitError?: unknown
}

/**
 * Props for the form under React's name, so code typed against
 * `@molecule/app-ui-react`'s `Form` compiles unchanged after swapping the
 * binding: React's members (`FormProps` plus the opaque `submitError`) in
 * Solid's form.
 *
 * Equal to {@link SolidFormProps} by definition, so the React-named contract
 * and the Solid one cannot drift.
 */
export type ReactFormProps = SolidFormProps

/**
 * Renders the Form component.
 *
 * Rejected async handlers render an accessible server-error list by default.
 * A new submit clears the previous failure; native action/method forms
 * retain native submission.
 *
 * @param props - The component props.
 * @returns The rendered form JSX.
 */
export const Form = withDisplayName<WithRef<SolidFormProps, HTMLFormElement>>((props) => {
  const [local, rest] = splitProps(props, [
    'children',
    'onFormSubmit',
    'submitting',
    'submitError',
    'className',
    'style',
    'testId',
    'onSubmit',
    'onReset',
    'action',
    'method',
    'noValidate',
  ])

  const cm = getClassMap()
  const { t } = useTranslation()
  const [failure, setFailure] = createSignal<{ error: unknown } | null>(null)
  const [pending, setPending] = createSignal(false)
  let attempt = 0
  onCleanup(() => {
    attempt++
  })

  const handleSubmit = (e: SubmitEvent & { currentTarget: HTMLFormElement }): void => {
    if (!local.onFormSubmit && !local.onSubmit) return
    const current = ++attempt
    // Collect the form data BEFORE the pending fieldset disables the
    // controls: React's setState defers its re-render past this read, while
    // Solid's signal update re-renders synchronously — reading after
    // `setPending(true)` would hand the caller an empty object.
    let data: Record<string, unknown> | undefined
    let meta: FormSubmitMeta | undefined
    if (local.onFormSubmit) {
      e.preventDefault()
      const collectedSubmission = collectFormSubmission(e.currentTarget, e.submitter)
      const { entries } = collectedSubmission
      meta = collectedSubmission.meta
      // `Object.fromEntries` defines every name as an own key: a repeated name
      // keeps its last value, and `__proto__` stays an ordinary field instead
      // of replacing the object's prototype.
      const collected: Record<string, unknown> = Object.fromEntries(entries)
      if (process.env.NODE_ENV !== 'production' && Object.keys(collected).length < entries.length) {
        console.error(
          "Form.onFormSubmit received repeated field names and keeps only their last values. Use the form's onSubmit handler for repeated entries.",
        )
      }
      data = collected
    }
    setFailure(null)
    setPending(true)
    void (async (): Promise<void> => {
      try {
        const submissions: Promise<void>[] = []
        const call = (handler: () => void | Promise<void>): void => {
          try {
            submissions.push(Promise.resolve(handler()))
          } catch (error) {
            submissions.push(Promise.reject(error))
          }
        }
        if (local.onFormSubmit && data) {
          call(() => (meta ? local.onFormSubmit?.(data, meta) : local.onFormSubmit?.(data)))
        }
        // Call both handlers before yielding: the native event's currentTarget is still valid.
        call(() => local.onSubmit?.(e))
        await Promise.all(submissions)
      } catch (error) {
        if (attempt === current) setFailure({ error })
      } finally {
        if (attempt === current) setPending(false)
      }
    })()
  }

  const error = createMemo<{ error: unknown } | null>(() => {
    if ('submitError' in props) {
      return local.submitError === undefined ? null : { error: local.submitError }
    }
    return failure()
  })

  const messages = createMemo<string[]>(() => {
    const current = error()
    return current
      ? formSubmitErrorMessages(
          current.error,
          t('ui.form.submitError', undefined, {
            defaultValue: 'Unable to submit. Please try again.',
          }),
        )
      : []
  })

  return (
    <form
      class={local.className}
      style={toStyleProps(local.style)}
      data-testid={local.testId}
      action={local.action}
      method={local.method}
      noValidate={local.noValidate}
      onSubmit={handleSubmit}
      onReset={local.onReset}
      {...reactDomProps(rest)}
    >
      <Show when={messages().length > 0}>
        <ul role="alert" class={cm.formError}>
          {/* React keys the messages `key={index}`, so `<Index>` — a
              position's `<li>` survives and its text updates. */}
          <Index each={messages()}>{(message) => <li>{message()}</li>}</Index>
        </ul>
      </Show>
      <fieldset disabled={local.submitting || pending()} class={cm.formFieldsetContents}>
        {local.children}
      </fieldset>
    </form>
  )
}, 'Form')

/**
 * Renders the FormField wrapper component.
 *
 * The error/hint `<p>` below is a same-DOM sibling — invisible to a screen
 * reader unless something actually points `aria-describedby` at it. When
 * `children` is a single element (the common case: one Input/Select/
 * Textarea/Checkbox), `id`/`aria-describedby`/`aria-invalid` are injected
 * onto its form control directly so its own label association and the
 * announced description both resolve correctly. Composite/text children
 * can't be safely injected into, so they fall back to label-only
 * association — consumers with custom composite fields should wire their
 * own `aria-describedby` (Input/Select/Textarea's own `error` prop remains
 * the fully-automatic path).
 *
 * @param props - The component props.
 * @returns The rendered form field JSX.
 */
export const FormField = withDisplayName<WithRef<FormFieldProps, HTMLDivElement>>((props) => {
  const [local, rest] = splitProps(props, [
    'children',
    'label',
    'name',
    'error',
    'hint',
    'required',
    'className',
    'style',
    'testId',
  ])

  const cm = getClassMap()
  // Fall back to a generated id when `name` is absent so `htmlFor`/the
  // error-message id never resolve to the literal string "undefined" —
  // and so they never collide across multiple id-less FormFields on the
  // same page (same class of bug fixed inside Input/Select/Textarea).
  const generatedId = createUniqueId()
  const errorId = (): string => `${generatedId}-field-error`
  const hintId = (): string => `${generatedId}-field-hint`

  // The children as they render now. `children` resolves them once per change,
  // so the nodes are kept between reads, and it follows children that change (a
  // `<For>` of fields counts its items, as React counts an array).
  const resolvedChildren = resolveNode(() => local.children)
  // The single element React's `isValidElement(children)` clones into, else null.
  const singleChild = (): Element | null => {
    const nodes = resolvedChildren.toArray()
    return nodes.length === 1 && nodes[0] instanceof Element ? nodes[0] : null
  }

  // The child's own id wins over the field id (React reads it from the
  // child's props at render time; here it is read from the mounted control).
  const [childId, setChildId] = createSignal<string | undefined>(undefined)
  const labelFor = (): string => childId() || local.name || generatedId

  const describedBy = (): string | undefined =>
    local.error ? errorId() : local.hint ? hintId() : undefined

  createEffect(() => {
    const child = singleChild()
    const control = child?.querySelector('input, textarea, select') ?? child
    if (!control) {
      setChildId(undefined)
      return
    }

    const message = describedBy()
    const invalid = !!local.error
    let originalId = control.id
    let originalDescription = control.getAttribute('aria-describedby')
    let originalInvalid = control.getAttribute('aria-invalid')
    let id = originalId
    let description = originalDescription
    let invalidState = originalInvalid

    // A child's own bindings may write these attributes without replacing its DOM node.
    // Reconcile just this control and preserve the child's latest values on cleanup.
    const sync = (): void => {
      if (control.id !== id) originalId = control.id
      const currentDescription = control.getAttribute('aria-describedby')
      if (currentDescription !== description) originalDescription = currentDescription
      const currentInvalid = control.getAttribute('aria-invalid')
      if (currentInvalid !== invalidState) originalInvalid = currentInvalid

      const existing = originalId && control.ownerDocument.getElementById(originalId)
      id = originalId && (!existing || existing === control) ? originalId : generatedId
      description = fieldDescription(originalDescription, message) ?? null
      invalidState = invalid ? 'true' : originalInvalid
      if (control.id !== id) control.id = id
      if (description !== currentDescription && description !== null)
        control.setAttribute('aria-describedby', description)
      if (invalidState !== currentInvalid && invalidState !== null)
        control.setAttribute('aria-invalid', invalidState)
      setChildId(id)
    }
    sync()
    const observer = new MutationObserver(sync)
    observer.observe(control, {
      attributes: true,
      attributeFilter: ['id', 'aria-describedby', 'aria-invalid'],
    })
    onCleanup(() => {
      observer.disconnect()
      if (originalId !== id && control.id === id) {
        if (originalId) control.id = originalId
        else control.removeAttribute('id')
      }
      if (
        description !== originalDescription &&
        control.getAttribute('aria-describedby') === description
      ) {
        if (originalDescription === null) control.removeAttribute('aria-describedby')
        else control.setAttribute('aria-describedby', originalDescription)
      }
      if (invalid && control.getAttribute('aria-invalid') === 'true') {
        if (originalInvalid === null) control.removeAttribute('aria-invalid')
        else control.setAttribute('aria-invalid', originalInvalid)
      }
    })
  })

  return (
    <div
      class={cm.cn(cm.inputWrapper, cm.sp('mb', 4), local.className)}
      style={toStyleProps(local.style)}
      data-testid={local.testId}
      {...reactDomProps(rest)}
    >
      <Show when={local.label}>
        <label
          for={labelFor()}
          class={cm.cn(cm.label({ required: !!local.required }), cm.labelBlock)}
        >
          {local.label}
        </label>
      </Show>
      {resolvedChildren()}
      <Show when={local.error}>
        <p id={errorId()} class={cm.formError}>
          {local.error}
        </p>
      </Show>
      <Show when={local.hint && !local.error}>
        <p id={hintId()} class={cm.formHint}>
          {local.hint}
        </p>
      </Show>
    </div>
  )
}, 'FormField')

/**
 * Renders the Label component.
 * @param props - The label attributes (`required` adds the marker).
 * @returns The rendered label JSX.
 */
export const Label = withDisplayName<
  WithRef<
    {
      children?: JSX.Element
      required?: boolean
      className?: string
    } & JSX.HTMLAttributes<HTMLLabelElement>,
    HTMLLabelElement
  >
>((props) => {
  const [local, rest] = splitProps(props, ['children', 'required', 'className', 'style'])
  const cm = getClassMap()

  return (
    <label
      class={cm.cn(cm.label({ required: !!local.required }), local.className)}
      {...reactDomProps(rest)}
    >
      {local.children}
    </label>
  )
}, 'Label')
