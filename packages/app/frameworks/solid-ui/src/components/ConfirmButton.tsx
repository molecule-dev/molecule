/**
 * ConfirmButton component.
 *
 * @module
 */

import {
  type Component,
  createEffect,
  createSignal,
  type JSX,
  on,
  onCleanup,
  Show,
  splitProps,
} from 'solid-js'

import { OverlayLayer } from '@molecule/app-overlay-dom'
import { ResolveNode, useTranslation } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'

import type { ButtonProps } from '../types.js'
import { reactDomProps, toStyleProps, type WithRef } from '../utilities/dom.js'

/**
 * Props for {@link ConfirmButton}.
 */
export interface ConfirmButtonProps extends Omit<
  ButtonProps,
  'onClick' | 'loading' | 'loadingText' | 'type'
> {
  /**
   * Fired ONLY on the confirming (second) click — i.e. when the action
   * actually commits. While the returned promise is pending the button stays
   * in its confirming state and ignores further clicks. If the promise rejects,
   * `onError` is called when provided; otherwise ConfirmButton renders an
   * inline `role="alert"` message so destructive failures never vanish silently.
   */
  onConfirm: () => void | Promise<void>
  /**
   * Optional error handler invoked if {@link ConfirmButtonProps.onConfirm} rejects.
   * When omitted, rejected confirmations display an inline accessible alert next to
   * the button.
   */
  onError?: (error: unknown) => void
  /** Visible label in the idle (armed-to-be-clicked) state. */
  label?: JSX.Element

  /**
   * Visible label in the armed state — the "click again to confirm" step.
   * Defaults to a localized "Confirm?" via the i18n bond.
   */
  confirmLabel?: JSX.Element
  /**
   * Visible label while {@link ConfirmButtonProps.onConfirm} is pending.
   * Defaults to a localized "Working…".
   */
  pendingLabel?: JSX.Element
  /** Accessible label in the armed state. */
  confirmAriaLabel?: string
  /** Accessible label while {@link ConfirmButtonProps.onConfirm} is pending. */
  pendingAriaLabel?: string
  /**
   * Seconds before the armed state auto-disarms back to idle. `0` disables
   * auto-disarm.
   */
  disarmSeconds?: number
}

/**
 * Two-step destructive-action button: the first click ARMS it ("Confirm?"),
 * the second commits. Auto-disarms after {@link ConfirmButtonProps.disarmSeconds}
 * (default 4s) so an armed-then-abandoned row can't surprise anyone later.
 *
 * The whole button is the target, the armed state is announced through
 * `aria-live`, and Escape disarms.
 *
 * @param props - Component props (see {@link ConfirmButtonProps}).
 * @returns The rendered two-step button.
 */
export const ConfirmButton: Component<WithRef<ConfirmButtonProps, HTMLButtonElement>> = (props) => {
  const [local, rest] = splitProps(props, [
    'onConfirm',
    'onError',
    'label',
    'children',
    'confirmLabel',
    'pendingLabel',
    'confirmAriaLabel',
    'pendingAriaLabel',
    'aria-label',
    'disarmSeconds',
    'disabled',
    'testId',
    'className',
    'style',
    'color',
    'size',
    'variant',
    'ref',
  ])

  const cm = getClassMap()
  const { t } = useTranslation()
  const [phase, setPhase] = createSignal<'idle' | 'armed' | 'pending'>('idle')
  const [errorMessage, setErrorMessage] = createSignal<string | null>(null)
  const disarmSeconds = (): number => local.disarmSeconds ?? 4

  /**
   * Returns the button to idle and cancels any pending auto-disarm.
   */
  const disarm = (): void => {
    setPhase('idle')
  }

  // The armed state schedules exactly one auto-disarm; leaving the state (and
  // unmounting) clears it.
  createEffect(
    on(phase, (current) => {
      if (current !== 'armed' || disarmSeconds() <= 0) return
      const timer = setTimeout(disarm, disarmSeconds() * 1000)
      onCleanup(() => clearTimeout(timer))
    }),
  )

  const layer = new OverlayLayer()
  let button: HTMLButtonElement | null = null
  createEffect(() => {
    const target = { current: button }
    layer.sync({
      open: phase() === 'armed',
      kind: 'popover',
      surface: target,
      anchor: target,
      dismissKey: true,
      onDismiss: disarm,
    })
  })
  onCleanup(() => layer.release())

  /**
   * Arms on the first click, commits on the second.
   *
   * @returns A promise resolving when the commit settles.
   */
  const handleClick = async (): Promise<void> => {
    if (phase() === 'idle') {
      setErrorMessage(null)
      setPhase('armed')
      return
    }
    if (phase() === 'pending') return
    setErrorMessage(null)
    setPhase('pending')
    try {
      await local.onConfirm()
    } catch (error) {
      if (local.onError) {
        local.onError(error)
      } else {
        const message =
          error instanceof Error && error.message.trim()
            ? error.message.trim()
            : t('ui.form.submitError', {}, { defaultValue: 'Unable to submit. Please try again.' })
        setErrorMessage(message)
      }
    } finally {
      setPhase('idle')
    }
  }

  const defaultConfirmText = (): string =>
    t('confirmButton.confirm', {}, { defaultValue: 'Confirm?' })
  const defaultPendingText = (): string =>
    t('confirmButton.pending', {}, { defaultValue: 'Working…' })

  const visibleLabel = (): JSX.Element =>
    phase() === 'pending' ? (
      (local.pendingLabel ?? defaultPendingText())
    ) : phase() === 'armed' ? (
      (local.confirmLabel ?? defaultConfirmText())
    ) : (
      <ResolveNode node={local.children}>
        {(content, present) => (
          <Show when={present()} fallback={local.label}>
            {content()}
          </Show>
        )}
      </ResolveNode>
    )

  const effectiveAriaLabel = (): string | undefined => {
    const idleLabel = local['aria-label']
    if (phase() === 'pending') {
      if (local.pendingAriaLabel !== undefined) return local.pendingAriaLabel
      if (!idleLabel) return undefined
      const prefix =
        typeof local.pendingLabel === 'string' ? local.pendingLabel : defaultPendingText()
      return `${prefix} — ${idleLabel}`
    }
    if (phase() === 'armed') {
      if (local.confirmAriaLabel !== undefined) return local.confirmAriaLabel
      if (!idleLabel) return undefined
      const prefix =
        typeof local.confirmLabel === 'string' ? local.confirmLabel : defaultConfirmText()
      return `${prefix} — ${idleLabel}`
    }
    return idleLabel
  }

  return (
    <>
      <button
        ref={(element) => {
          button = element
          if (typeof local.ref === 'function') local.ref(element)
        }}
        type="button"
        onClick={() => void handleClick()}
        disabled={local.disabled || phase() === 'pending'}
        aria-live="polite"
        aria-label={effectiveAriaLabel()}
        data-state={phase()}
        data-testid={local.testId}
        class={cm.cn(
          cm.button({
            color: phase() === 'armed' ? 'error' : (local.color ?? 'primary'),
            size: local.size,
            variant: local.variant,
          }),
          local.className,
        )}
        style={toStyleProps(local.style)}
        {...reactDomProps(rest)}
      >
        {visibleLabel()}
      </button>
      <Show when={errorMessage()}>
        {(message) => (
          <span role="alert" class={cm.formError}>
            {message()}
          </span>
        )}
      </Show>
    </>
  )
}
