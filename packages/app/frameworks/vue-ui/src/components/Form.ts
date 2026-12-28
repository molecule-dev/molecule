/**
 * Form components.
 *
 * @module
 */

import {
  cloneVNode,
  defineComponent,
  getCurrentInstance,
  h,
  isVNode,
  onUnmounted,
  type PropType,
  ref,
  useId,
  type VNode,
  type VNodeChild,
} from 'vue'

import type { FormProps } from '@molecule/app-ui'
import { collectFormSubmission, getClassMap } from '@molecule/app-ui'
import { useTranslation } from '@molecule/app-vue'

import {
  childProp,
  classOf,
  defaultChildren,
  fieldDescription,
  opaqueProp,
  restAttrs,
  styleOf,
} from '../utilities/attrs.js'
import { useElementRef } from '../utilities/elementRef.js'
import { setDisplayName } from './displayName.js'
import { formSubmitErrorMessages } from './formSubmitError.js'

// Web bundlers substitute this at build time.
declare const process: { env: { NODE_ENV?: string } }

/** Props for the Vue form, including a failure managed by an external form controller. */
export interface ReactFormProps extends FormProps {
  /** A rejected submission, for example useForm().formState.submitError. */
  submitError?: unknown
}

/**
 * Vue Form UI component with UIClassMap-driven styling.
 *
 * Faithful port of `@molecule/app-ui-react`'s Form. Rejected async handlers
 * render an accessible server-error list by default. A new submit clears the
 * previous failure; native action/method forms retain native submission.
 */
export const Form = defineComponent({
  name: 'MForm',
  inheritAttrs: false,
  props: {
    children: childProp,
    action: String,
    method: String as PropType<FormProps['method']>,
    noValidate: Boolean,
    submitting: Boolean,
    // Vue's "no runtime type validation" declaration: the opaque failure value
    // React accepts passes through without a runtime type check.
    submitError: opaqueProp,
    className: String,
    style: [String, Object] as PropType<FormProps['style']>,
    testId: String,
    // The submit handlers are declared props, so each submit calls the ones the parent passed
    // last (a value read from attrs in setup would keep the first render's handler). Absent,
    // a prop is undefined: React's `!onFormSubmit && !onSubmit` check reads the same.
    onFormSubmit: Function as PropType<FormProps['onFormSubmit']>,
    onSubmit: Function as PropType<FormProps['onSubmit']>,
  },
  setup(props, { attrs, slots, expose }) {
    const cm = getClassMap()
    const { t } = useTranslation()
    const element = useElementRef<HTMLFormElement>(expose)
    // React decides "the caller owns the error" with
    // `Object.hasOwn(props, 'submitError')`, which is false when the prop was
    // never passed. Vue's declared props always exist on `props` (undefined
    // when absent), so presence is read from the vnode the parent rendered
    // this instance with — a caller who passes `submitError={undefined}`
    // controls the error (and clears a captured failure), exactly as in React.
    // Outside an instance (a unit test calling `setup` directly) the props
    // object itself is the answer.
    const instance = getCurrentInstance()
    const submitErrorProvided = (): boolean => {
      const vnodeProps = instance?.vnode.props
      if (!vnodeProps) return Object.hasOwn(props, 'submitError')
      return Object.hasOwn(vnodeProps, 'submitError') || Object.hasOwn(vnodeProps, 'submit-error')
    }
    const failure = ref<{ error: unknown } | null>(null)
    const pending = ref(false)
    let attempt = 0
    // React's mount-effect cleanup bumps the attempt counter, so a submission
    // still in flight when the form unmounts can never set state again.
    onUnmounted(() => {
      attempt++
    })

    // Bound only as the <form> element's submit listener, so currentTarget is that form,
    // as React's FormEvent<HTMLFormElement> types it.
    const handleSubmit = async (e: Event & { currentTarget: HTMLFormElement }): Promise<void> => {
      const { onFormSubmit, onSubmit } = props
      if (!onFormSubmit && !onSubmit) return
      const current = ++attempt
      failure.value = null
      pending.value = true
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
          const rawSubmitter = 'submitter' in e ? (e as SubmitEvent).submitter : null
          const { entries, meta } = collectFormSubmission(e.currentTarget, rawSubmitter)
          // `Object.fromEntries` defines every name as an own key: a repeated name
          // keeps its last value, and `__proto__` stays an ordinary field instead
          // of replacing the object's prototype.
          const data: Record<string, unknown> = Object.fromEntries(entries)
          if (process.env.NODE_ENV !== 'production' && Object.keys(data).length < entries.length) {
            console.error(
              "Form.onFormSubmit received repeated field names and keeps only their last values. Use the form's onSubmit handler for repeated entries.",
            )
          }
          call(() => (meta ? onFormSubmit(data, meta) : onFormSubmit(data)))
        }
        // Call both handlers before yielding: the native event's currentTarget is still valid.
        call(() => onSubmit?.(e))
        await Promise.all(submissions)
      } catch (error) {
        if (attempt === current) failure.value = { error }
      } finally {
        if (attempt === current) pending.value = false
      }
    }

    return () => {
      const error = submitErrorProvided()
        ? props.submitError === undefined
          ? null
          : { error: props.submitError }
        : failure.value
      const messages = error
        ? formSubmitErrorMessages(
            error.error,
            t('ui.form.submitError', undefined, {
              defaultValue: 'Unable to submit. Please try again.',
            }),
          )
        : []

      const children: VNodeChild[] = []
      if (messages.length > 0) {
        children.push(
          h(
            'ul',
            { role: 'alert', class: cm.formError },
            messages.map((message, index) => h('li', { key: index }, message)),
          ),
        )
      }
      children.push(
        h(
          'fieldset',
          { disabled: props.submitting || pending.value, class: cm.formFieldsetContents },
          defaultChildren(slots.default, props.children),
        ),
      )

      const rest = restAttrs(attrs)

      return h(
        'form',
        {
          ref: element,
          class: cm.cn(...classOf(props.className, attrs)),
          style: styleOf(props.style, attrs),
          'data-testid': props.testId,
          action: props.action,
          method: props.method,
          noValidate: props.noValidate,
          onSubmit: handleSubmit,
          ...rest,
        },
        children,
      )
    }
  },
})

setDisplayName(Form, 'Form')

const labelable = new Set(['button', 'input', 'meter', 'output', 'progress', 'select', 'textarea'])

/** Connect a single control through a chain of native layout elements or fragments. */
function connectField(
  node: VNode,
  generatedId: string,
  message: string | undefined,
  invalid: boolean,
): { content: VNode; controlId: string } | undefined {
  if (
    typeof node.type === 'symbol' ||
    (typeof node.type === 'string' && !labelable.has(node.type))
  ) {
    if (!Array.isArray(node.children) || node.children.length !== 1 || !isVNode(node.children[0]))
      return
    const child = connectField(node.children[0], generatedId, message, invalid)
    if (child) return { controlId: child.controlId, content: h(node, null, [child.content]) }
    return
  }
  const explicit = node.props?.id
  const controlId = typeof explicit === 'string' && explicit ? explicit : generatedId
  return {
    controlId,
    content: cloneVNode(node, {
      id: controlId,
      ...(message
        ? { 'aria-describedby': fieldDescription(node.props?.['aria-describedby'], message) }
        : {}),
      ...(invalid ? { 'aria-invalid': true } : {}),
    }),
  }
}

/**
 * Form field wrapper component.
 *
 * Faithful port of `@molecule/app-ui-react`'s FormField: the label, the field
 * and the error/hint note, with `id` / `aria-describedby` / `aria-invalid`
 * injected onto a single real child element so its label association and the
 * announced description resolve correctly (composite or multiple children fall
 * back to label-only association).
 */
export const FormField = defineComponent({
  name: 'MFormField',
  inheritAttrs: false,
  props: {
    children: childProp,
    label: String,
    name: String,
    error: String,
    hint: String,
    required: Boolean,
    className: String,
    style: [String, Object] as PropType<Record<string, string | number> | string>,
    testId: String,
  },
  setup(props, { attrs, slots, expose }) {
    const cm = getClassMap()
    const element = useElementRef<HTMLDivElement>(expose)
    // Fall back to a generated id when `name` is absent so `htmlFor`/the
    // error-message id never resolve to the literal string "undefined" —
    // and so they never collide across multiple id-less FormFields on the
    // same page (same class of bug fixed inside Input/Select/Textarea).
    // Allocated once per instance, like React's `useId()`; the conformance
    // normalizer renumbers ids by document order either way.
    const generatedId = `mol-form-field-${useId()}`
    return () => {
      const errorId = `${generatedId}-field-error`
      const hintId = `${generatedId}-field-hint`
      const describedBy = props.error ? errorId : props.hint ? hintId : undefined

      const children = defaultChildren(slots.default, props.children) ?? []
      const only = children.length === 1 ? children[0] : undefined
      const connected =
        only && isVNode(only)
          ? connectField(only, generatedId, describedBy, !!props.error)
          : undefined
      const content = connected?.content ?? children
      const controlId = connected?.controlId ?? (props.name || generatedId)

      const rootChildren: VNodeChild[] = []
      if (props.label) {
        rootChildren.push(
          h(
            'label',
            {
              for: controlId,
              class: cm.cn(cm.label({ required: !!props.required }), cm.labelBlock),
            },
            props.label,
          ),
        )
      }
      rootChildren.push(content)
      if (props.error) {
        rootChildren.push(h('p', { id: errorId, class: cm.formError }, props.error))
      }
      if (props.hint && !props.error) {
        rootChildren.push(h('p', { id: hintId, class: cm.formHint }, props.hint))
      }

      return h(
        'div',
        {
          ref: element,
          class: cm.cn(cm.inputWrapper, cm.sp('mb', 4), ...classOf(props.className, attrs)),
          style: styleOf(props.style, attrs),
          'data-testid': props.testId,
          ...restAttrs(attrs),
        },
        rootChildren,
      )
    }
  },
})

setDisplayName(FormField, 'FormField')

/**
 * Vue Label UI component for form fields, with optional required indicator.
 *
 * Faithful port of `@molecule/app-ui-react`'s Label: the required marker and
 * the caller's className on one `<label>`, every other attribute (htmlFor,
 * aria-*, data-*, …) forwarded verbatim like React's rest spread.
 */
export const Label = defineComponent({
  name: 'MLabel',
  inheritAttrs: false,
  props: {
    children: childProp,
    required: Boolean,
    className: String,
    lang: String,
  },
  setup(props, { attrs, slots, expose }) {
    const cm = getClassMap()
    const element = useElementRef<HTMLLabelElement>(expose)

    return () =>
      h(
        'label',
        {
          ref: element,
          ...restAttrs(attrs),
          lang: props.lang,
          class: cm.cn(
            cm.label({ required: !!props.required }),
            ...classOf(props.className, attrs),
          ),
          style: styleOf(undefined, attrs),
        },
        defaultChildren(slots.default, props.children),
      )
  },
})

setDisplayName(Label, 'Label')
