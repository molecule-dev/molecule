<!--
  Textarea: label + error/hint + autoResize (controlled and uncontrolled —
  autoResize listens to real input events on the element).
-->
<script lang="ts">
  import { fieldLayout, getClassMap, isFieldChangeEvent } from '@molecule/app-ui'

  import { reactAttrs, withoutEvents } from '../attrs.js'
  import { spreadEvents } from '../dom.js'
  import { enclosingFieldControl, joinDescribedBy, registerFieldControl } from '../field-id.js'
  import { reactStyle } from '../style.js'
  import type { TextareaProps } from '../types.js'

  let {
    ref = $bindable(null),
    size = 'md',
    align,
    label,
    labelPosition = 'inside',
    error,
    hint,
    'aria-describedby': description,
    'aria-invalid': invalid,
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
  }: TextareaProps = $props()

  const cm = $derived(getClassMap())
  // A column around the label, the control and the message, so the control's margin moves
  // the control on every renderer (the same layout in every framework's kit).
  const field = $derived(fieldLayout(cm))
  const generatedId = $props.id()
  const fieldControl = enclosingFieldControl()
  const inField = $derived(!!(ref && fieldControl?.isControl(ref)))
  const textareaId = $derived(
    id || (!label && !hint && !error && !inField ? name : undefined) || generatedId,
  )
  const fieldDescribedBy = $derived(inField ? fieldControl?.describedBy() : undefined)
  const fieldInvalid = $derived(inField && !!fieldControl?.invalid())
  const describedByIds = $derived(
    joinDescribedBy(
      description,
      fieldDescribedBy,
      error ? `${textareaId}-error` : hint ? `${textareaId}-hint` : undefined,
    ),
  )
  const isInsideLabel = $derived(!!label && labelPosition !== 'outside')
  const isOutsideLabel = $derived(!!label && labelPosition === 'outside')
  const textareaClasses = $derived(
    cm.cn(cm.textarea({ error: !!error, size, align, hasLabel: isInsideLabel }), className),
  )

  const resize = (): void => {
    const element = ref
    if (!autoResize || !element) return
    element.style.height = 'auto'
    element.style.height = `${element.scrollHeight}px`
  }

  // Clear the previous measurement when the bounds change or growing stops.
  // Uncontrolled usage catches real keystrokes through input events.
  $effect(() => {
    void minRows
    void maxRows
    const element = ref
    if (!autoResize || !element) return
    element.addEventListener('input', resize)
    return () => {
      element.removeEventListener('input', resize)
      element.style.height = ''
    }
  })

  // Measure after the old height is cleared and the new rows and bounds are applied.
  $effect(() => {
    void value
    void minRows
    void maxRows
    resize()
  })

  const shownValue = $derived(value !== undefined ? value : (defaultValue ?? undefined))

  const handleChange = (e: Event & { currentTarget: HTMLTextAreaElement }): void => {
    if (!isFieldChangeEvent(e)) return
    onChange?.(e)
    onValueChange?.(e.currentTarget.value)
    // Controlled value without a caller update keeps its prop value.
    if (value !== undefined && ref) ref.value = value
  }
</script>

<div class={field.root}>
  {#if isOutsideLabel}
    <label for={textareaId} class={cm.cn(cm.label({ required: !!required }), cm.labelBlock)}
      >{label}</label
    >
  {/if}
  <div class={field.inner}>
    <textarea
      bind:this={ref}
      use:registerFieldControl={fieldControl}
      id={textareaId}
      {name}
      value={shownValue}
      {placeholder}
      {disabled}
      {required}
      rows={rows || minRows}
      aria-invalid={!!error || fieldInvalid || (invalid ?? false)}
      aria-describedby={describedByIds}
      class={textareaClasses}
      use:reactStyle={autoResize
        ? {
            resize: 'none',
            ...style,
            minHeight: `${Math.min(minRows, maxRows ?? Infinity)}lh`,
            ...(maxRows === undefined ? {} : { maxHeight: `${maxRows}lh` }),
          }
        : style}
      data-testid={testId}
      oninput={handleChange}
      onfocusin={onFocus}
      onfocusout={onBlur}
      {...reactAttrs(withoutEvents(rest))}
      use:spreadEvents={rest}></textarea>
    {#if isInsideLabel}
      <label
        for={textareaId}
        class={cm.fieldLabelInside({ size, required: !!required, error: !!error })}>{label}</label
      >
    {/if}
  </div>
  {#if error}
    <p id={`${textareaId}-error`} class={cm.formError}>{error}</p>
  {/if}
  {#if hint && !error}
    <p id={`${textareaId}-hint`} class={cm.formHint}>{hint}</p>
  {/if}
</div>
