<!--
  FormField: label + child + error/hint wiring.

  React injects id / aria-describedby / aria-invalid onto a single element
  child via cloneElement. Snippets cannot be cloned, so this component applies
  the same injection to the single rendered child's form-control element after
  render. It keeps existing control ids and descriptions and removes the field's
  own contributions when the control or validation state changes.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import { reactAttrs, withoutEvents } from '../attrs.js'
  import { spreadEvents } from '../dom.js'
  import { provideFieldControl } from '../field-id.js'
  import { reactStyle } from '../style.js'
  import type { FormFieldProps } from '../types.js'

  let {
    ref = $bindable(null),
    children,
    label,
    name,
    error,
    hint,
    required,
    className,
    style,
    testId,
    ...rest
  }: FormFieldProps = $props()

  const cm = $derived(getClassMap())
  const generatedId = $props.id()
  const errorId = $derived(`${generatedId}-error`)
  const hintId = $derived(`${generatedId}-hint`)
  const describedBy = $derived(error ? errorId : hint ? hintId : undefined)
  // Every other declared prop (id, title, aria-*, data-*, automationId as
  // data-mol-id, the DOM event handlers) reaches the root wrapper.
  const attributes = $derived(reactAttrs(withoutEvents(rest)))

  let labelEl = $state<HTMLLabelElement | null>(null)
  let errorEl = $state<HTMLParagraphElement | null>(null)
  let hintEl = $state<HTMLParagraphElement | null>(null)
  let ownedControl = $state<Element | null>(null)
  const managedControls = new WeakSet<Element>()
  provideFieldControl({
    isControl: (element) => element === ownedControl,
    describedBy: () => describedBy,
    invalid: () => !!error,
    manage: (element) => {
      managedControls.add(element)
      return () => {
        managedControls.delete(element)
      }
    },
  })

  $effect(() => {
    const root = ref
    if (!root || !children) return
    const labelNode = labelEl
    const ownNodes = [labelNode, errorEl, hintEl]
    const fallbackId = generatedId
    const message = describedBy
    const invalid = !!error
    let release: (() => void) | undefined

    /** Reconnects a field when its child replaces the control or updates its attributes. */
    function connect(): void {
      observer.disconnect()
      release?.()
      release = undefined
      const contributed = Array.from(root!.children).filter(
        (el) => !ownNodes.some((own) => el === own),
      )
      const only = contributed.length === 1 ? contributed[0] : undefined
      const selector = 'input, select, textarea'
      const control = only?.matches(selector) ? only : only?.querySelector(selector)
      ownedControl = control ?? null
      if (!control && labelNode) labelNode.htmlFor = name || fallbackId
      if (control) {
        if (!control.id) control.id = fallbackId
        if (labelNode) labelNode.htmlFor = control.id
        if (!managedControls.has(control)) {
          const original = control.getAttribute('aria-invalid')
          const descriptions = (): string[] =>
            (control.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean)
          const added = message && !descriptions().includes(message)
          if (added)
            control.setAttribute('aria-describedby', [...descriptions(), message].join(' '))
          const setInvalid = invalid && original !== 'true'
          if (setInvalid) control.setAttribute('aria-invalid', 'true')
          release = () => {
            if (added) {
              const remaining = descriptions().filter((id) => id !== message)
              if (remaining.length) control.setAttribute('aria-describedby', remaining.join(' '))
              else control.removeAttribute('aria-describedby')
            }
            if (setInvalid && control.getAttribute('aria-invalid') === 'true') {
              if (original === null) control.removeAttribute('aria-invalid')
              else control.setAttribute('aria-invalid', original)
            }
          }
        }
      }
      observer.observe(root!, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ['id', 'aria-describedby', 'aria-invalid'],
      })
    }

    const observer = new MutationObserver(connect)
    connect()
    return () => {
      observer.disconnect()
      release?.()
    }
  })
</script>

<div
  bind:this={ref}
  class={cm.cn(cm.inputWrapper, cm.sp('mb', 4), className)}
  use:reactStyle={style}
  data-testid={testId}
  {...attributes}
  use:spreadEvents={rest}
>
  {#if label}
    <label
      bind:this={labelEl}
      for={name || generatedId}
      class={cm.cn(cm.label({ required: !!required }), cm.labelBlock)}>{label}</label
    >
  {/if}
  {@render children?.()}
  {#if error}
    <p bind:this={errorEl} id={errorId} class={cm.formError}>{error}</p>
  {/if}
  {#if hint && !error}
    <p bind:this={hintEl} id={hintId} class={cm.formHint}>{hint}</p>
  {/if}
</div>
