<!--
  ConfirmButton: two-step destructive-action button. The first click arms it
  ("Confirm?"), the second commits; it auto-disarms after disarmSeconds
  (default 4s), Escape disarms, and while onConfirm is pending the button
  ignores further clicks. The armed state is announced through aria-live.
-->
<script lang="ts">
  import { OverlayLayer } from '@molecule/app-overlay-dom'
  import { useTranslation } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'

  import { reactAttrs, withoutEvents } from '../attrs.js'
  import { spreadEvents } from '../dom.js'
  import { reactStyle } from '../style.js'
  import type { ConfirmButtonProps } from '../types.js'
  import ReactNode from './ReactNode.svelte'

  let {
    children,
    ref = $bindable(null),
    onConfirm,
    onError,
    label,
    confirmLabel,
    pendingLabel,
    confirmAriaLabel,
    pendingAriaLabel,
    'aria-label': ariaLabel,
    disarmSeconds = 4,
    disabled,
    testId,
    className,
    color,
    size,
    variant,
    style,
    ...rest
  }: ConfirmButtonProps = $props()

  const { t } = useTranslation()
  const cm = $derived(getClassMap())
  let phase = $state<'idle' | 'armed' | 'pending'>('idle')
  let errorMessage = $state<string | null>(null)
  let disarmTimer: ReturnType<typeof setTimeout> | null = null

  const disarm = (): void => {
    if (disarmTimer) clearTimeout(disarmTimer)
    disarmTimer = null
    phase = 'idle'
  }

  $effect(() => {
    return () => {
      if (disarmTimer) clearTimeout(disarmTimer)
    }
  })

  $effect(() => {
    if (phase !== 'armed' || disarmSeconds <= 0) return
    disarmTimer = setTimeout(disarm, disarmSeconds * 1000)
    return () => {
      if (disarmTimer) clearTimeout(disarmTimer)
    }
  })

  const layer = new OverlayLayer()
  $effect(() => {
    const target = { current: ref }
    layer.sync({
      open: phase === 'armed',
      kind: 'popover',
      surface: target,
      anchor: target,
      dismissKey: true,
      onDismiss: disarm,
    })
  })
  $effect(() => () => layer.release())

  const handleClick = (): void => {
    if (phase === 'idle') {
      errorMessage = null
      phase = 'armed'
      return
    }
    if (phase === 'pending') return
    errorMessage = null
    phase = 'pending'
    void (async () => {
      try {
        await onConfirm()
      } catch (error) {
        if (onError) {
          onError(error)
        } else {
          const message =
            error instanceof Error && error.message.trim()
              ? error.message.trim()
              : t(
                  'ui.form.submitError',
                  {},
                  { defaultValue: 'Unable to submit. Please try again.' },
                )
          errorMessage = message
        }
      } finally {
        phase = 'idle'
      }
    })()
  }
  const defaultConfirmText = $derived(t('confirmButton.confirm', {}, { defaultValue: 'Confirm?' }))
  const defaultPendingText = $derived(t('confirmButton.pending', {}, { defaultValue: 'Working…' }))
  const effectiveAriaLabel = $derived.by((): string | undefined => {
    const idleLabel = typeof ariaLabel === 'string' ? ariaLabel : undefined
    if (phase === 'pending') {
      if (pendingAriaLabel !== undefined) return pendingAriaLabel
      if (!idleLabel) return undefined
      const prefix = typeof pendingLabel === 'string' ? pendingLabel : defaultPendingText
      return `${prefix} — ${idleLabel}`
    }
    if (phase === 'armed') {
      if (confirmAriaLabel !== undefined) return confirmAriaLabel
      if (!idleLabel) return undefined
      const prefix = typeof confirmLabel === 'string' ? confirmLabel : defaultConfirmText
      return `${prefix} — ${idleLabel}`
    }
    return idleLabel
  })
</script>

<button
  bind:this={ref}
  type="button"
  onclick={handleClick}
  disabled={disabled || phase === 'pending'}
  aria-live="polite"
  aria-label={effectiveAriaLabel}
  data-state={phase}
  data-testid={testId}
  class={cm.cn(
    cm.button({ color: phase === 'armed' ? 'error' : (color ?? 'primary'), size, variant }),
    className,
  )}
  use:reactStyle={style}
  {...reactAttrs(withoutEvents(rest))}
  use:spreadEvents={rest}
>
  {#if phase === 'pending'}
    {#if pendingLabel}<ReactNode node={pendingLabel} />{:else}{t(
        'confirmButton.pending',
        {},
        { defaultValue: 'Working…' },
      )}{/if}
  {:else if phase === 'armed'}
    {#if confirmLabel}<ReactNode node={confirmLabel} />{:else}{t(
        'confirmButton.confirm',
        {},
        { defaultValue: 'Confirm?' },
      )}{/if}
  {:else}
    {#if typeof children === 'function'}{@render children?.()}{:else if children != null}{children}{:else}<ReactNode
        node={label}
      />{/if}
  {/if}
</button>{#if errorMessage}<span role="alert" class={cm.formError}>{errorMessage}</span>{/if}
