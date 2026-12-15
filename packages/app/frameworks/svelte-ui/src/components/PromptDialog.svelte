<!--
  PromptDialog: the shared "ask for a short string" modal replacing
  window.prompt. onSubmit receives the RAW entered value; resolve closes and
  resets the dialog, reject/throw keeps it open with the value intact. While
  the promise is pending the input and both buttons are disabled. Enter
  submits; Escape and the backdrop cancel exactly like a Modal.
-->
<script lang="ts">
  import { untrack } from 'svelte'

  import { contentNodes, useTranslation } from '@molecule/app-svelte'
  import { getClassMap, type OverlayTarget } from '@molecule/app-ui'

  import { contentPresence } from '../content-presence.js'
  import { useGeneratedId } from '../dom.js'
  import { rendersNode } from '../node.js'
  import type { PromptDialogProps } from '../types.js'
  import Button from './Button.svelte'
  import Input from './Input.svelte'
  import Modal from './Modal.svelte'
  import ReactNode from './ReactNode.svelte'

  let {
    className,
    open,
    onClose,
    title,
    description,
    placeholder,
    initialValue = '',
    onSubmit,
    confirmLabel,
    cancelLabel,
    destructive = false,
    inputMolId,
    confirmMolId,
    cancelMolId,
    children,
  }: PromptDialogProps = $props()

  const { t } = useTranslation()
  const cm = $derived(getClassMap())
  // The dialog names itself with its visible title and, when rendered, its
  // description (WAI-ARIA dialog pattern): the ids reach the dialog element
  // through Modal's `aria-*` pass-through, so screen readers announce
  // "Rename board — The slug updates automatically." instead of an unnamed
  // dialog (axe `aria-dialog-name`).
  const titleId = useGeneratedId()
  const descriptionId = useGeneratedId()
  // A title that renders nothing (React's `slot(title)`) names nothing, so the
  // dialog then points at no heading. A snippet's value cannot say that
  // (`{#each}` over no rows), so the rendered content is measured instead.
  let titleRenders = $state(false)
  const reportTitle = (renders: boolean): void => {
    titleRenders = renders
  }
  const headingId = $derived(titleRenders ? titleId : undefined)
  const hasDescription = $derived(rendersNode(description))
  // Re-seed from initialValue each open so a reopened dialog shows the
  // CURRENT value, not whatever the user typed last time.
  let value = $state(untrack(() => initialValue))
  let pending = $state(false)
  let titleEl = $state<HTMLHeadingElement | null>(null)
  let formEl = $state<HTMLFormElement | null>(null)
  // React names the input with the title when it is a plain string, else the
  // placeholder. A Svelte title is a snippet, so the string case is detected
  // after it renders: exactly one text node under the heading. The opening
  // label is deliberately seeded ONCE from placeholder; the effect below
  // re-derives it from the rendered title, so `untrack` states that the
  // initial read is intentional.
  let inputLabel = $state<string | undefined>(untrack(() => placeholder))

  $effect(() => {
    if (open) {
      value = initialValue
      pending = false
    }
  })

  // The dialog exists to take one string, so opening it puts focus in the input.
  const inputTarget: OverlayTarget = {
    get current() {
      return formEl?.querySelector<HTMLInputElement>('input') ?? null
    },
  }

  $effect(() => {
    void title
    void open
    // Comment anchors and empty placeholder text nodes are Svelte bookkeeping,
    // not content: what remains is what the snippet actually rendered.
    const nodes = titleEl ? contentNodes(titleEl) : []
    const text =
      nodes.length === 1 && nodes[0] && nodes[0].nodeType === 3 ? nodes[0].textContent : ''
    inputLabel = text || placeholder
  })

  const handleSubmit = (e: SubmitEvent): void => {
    e.preventDefault()
    if (pending) return
    pending = true
    void (async () => {
      try {
        await onSubmit(value)
        // A parent that keeps the dialog open (a multi-stage flow advancing
        // in onClose) gets a form that accepts the next submit.
        pending = false
        onClose()
      } catch (_error) {
        // Deliberate: a rejection or a synchronous throw keeps the dialog
        // open (the caller renders the error through children); the value
        // stays intact.
        pending = false
      }
    })()
  }
</script>

<Modal
  {className}
  {open}
  onClose={pending ? () => undefined : onClose}
  initialFocus={inputTarget}
  aria-labelledby={headingId}
  aria-describedby={hasDescription ? descriptionId : undefined}
>
  <form bind:this={formEl} onsubmit={handleSubmit}>
    <div class={cm.stack(3)}>
      <h2
        id={headingId}
        bind:this={titleEl}
        {@attach contentPresence(reportTitle)}
        class={cm.cn(cm.textSize('lg'), cm.fontWeight('bold'))}
      >
        <ReactNode node={title} />
      </h2>
      {#if hasDescription}<p id={descriptionId} class={cm.textSize('sm')}>
          <ReactNode node={description} />
        </p>{/if}
      <Input
        {value}
        onValueChange={(next) => (value = next)}
        {placeholder}
        aria-label={inputLabel}
        disabled={pending}
        data-mol-id={inputMolId}
      />
      {#if typeof children === 'function'}{@render children?.()}{:else if children != null}{children}{/if}
      <div class={cm.flex({ justify: 'end', gap: 'sm' })}>
        <Button
          type="button"
          variant="ghost"
          onClick={onClose}
          disabled={pending}
          data-mol-id={cancelMolId}
        >
          {#if cancelLabel}<ReactNode node={cancelLabel} />{:else}{t(
              'prompt.cancel',
              {},
              { defaultValue: 'Cancel' },
            )}{/if}
        </Button>
        <Button
          type="submit"
          variant="solid"
          color={destructive ? 'error' : 'primary'}
          disabled={pending}
          data-mol-id={confirmMolId}
        >
          {#if confirmLabel}<ReactNode node={confirmLabel} />{:else}{t(
              'prompt.confirm',
              {},
              { defaultValue: 'Confirm' },
            )}{/if}
        </Button>
      </div>
    </div>
  </form>
</Modal>
