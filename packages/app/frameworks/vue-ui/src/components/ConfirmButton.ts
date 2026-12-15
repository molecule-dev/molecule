/**
 * ConfirmButton component — the two-step destructive-action button.
 *
 * Vue port of `@molecule/app-ui-react`'s ConfirmButton (see that source for
 * the design notes). The first click ARMS the button ("Confirm?"), the second
 * commits; it auto-disarms after `disarmSeconds` (default 4s) and Escape
 * disarms it.
 *
 * @example
 * ```ts
 * import { ConfirmButton } from '@molecule/app-ui-vue'
 * ```
 *
 * @module
 */

import { defineComponent, h, onUnmounted, type PropType, ref, type VNodeChild, watch } from 'vue'

import { OverlayLayer } from '@molecule/app-overlay-dom'
import { getClassMap } from '@molecule/app-ui'
import { useTranslation } from '@molecule/app-vue'

import type { ButtonProps } from '../types.js'
import {
  childProp,
  classOf,
  renderedDefaultChildren,
  restAttrs,
  styleOf,
} from '../utilities/attrs.js'
import { useElementRef } from '../utilities/elementRef.js'

/** The arm/commit lifecycle a {@link ConfirmButton} moves through. */
type ConfirmPhase = 'idle' | 'armed' | 'pending'

/**
 * Props for {@link ConfirmButton}.
 *
 * Vue port of `@molecule/app-ui-react`'s `ConfirmButtonProps`: the button
 * props React's declaration inherits (minus the ones this component owns or
 * forwards itself), with React's `ReactNode` labels as nodes. Anything else
 * a caller passes — `data-*`, `aria-*`, DOM listeners — falls through to the
 * rendered button, as React's `...rest` does.
 */
export interface ConfirmButtonProps extends Omit<
  ButtonProps,
  'onClick' | 'onConfirm' | 'type' | 'value'
> {
  /**
   * Fired ONLY on the confirming (second) click — when the action actually
   * commits. Declared as a plain prop (not an emit) because the button
   * AWAITS its return to decide when to return to idle. If the promise
   * rejects, `onError` is called when provided; otherwise ConfirmButton
   * renders an inline `role="alert"` message so destructive failures never
   * vanish silently.
   */
  onConfirm: () => void | Promise<void>
  /**
   * Optional error handler invoked if {@link onConfirm} rejects. When omitted,
   * rejected confirmations display an inline accessible alert next to the
   * button.
   */
  onError?: (error: unknown) => void
  /** Visible label in the idle (armed-to-be-clicked) state. */
  label?: VNodeChild

  /** Visible label in the armed state — the "click again to confirm" step. */
  confirmLabel?: VNodeChild
  /** Visible label while `onConfirm` is pending. */
  pendingLabel?: VNodeChild
  /** Accessible label in the armed state. */
  confirmAriaLabel?: string
  /** Accessible label while `onConfirm` is pending. */
  pendingAriaLabel?: string
  /**
   * Seconds before the armed state auto-disarms back to idle; `0` disables
   * auto-disarm.
   */
  disarmSeconds?: number
  /** Disable the control entirely (idle and confirming states). */
  disabled?: boolean
  /** data-mol-id for the button (all states share one element). */
  testId?: string
}

/**
 * Two-step destructive-action button: the first click ARMS it ("Confirm?"),
 * the second commits. Auto-disarms after `disarmSeconds` (default 4s) so an
 * armed-then-abandoned row can't surprise anyone later; the armed state is
 * announced through `aria-live`, and Escape disarms.
 *
 * While the `onConfirm` promise is pending the button stays in its pending
 * state (label `pendingLabel`, disabled) and ignores further clicks.
 *
 * @param props - Component props (onConfirm/label/confirmLabel/pendingLabel/
 * disarmSeconds/disabled/testId plus ButtonProps).
 */
export const ConfirmButton = defineComponent({
  name: 'MConfirmButton',
  inheritAttrs: false,
  props: {
    children: childProp,
    /**
     * Fired ONLY on the confirming (second) click — when the action actually
     * commits. Declared as a plain prop (not an emit) because the button
     * AWAITS its return to decide when to return to idle.
     */
    onConfirm: {
      type: Function as PropType<ConfirmButtonProps['onConfirm']>,
      required: true,
    },
    /**
     * Optional error handler invoked if `onConfirm` rejects. Declared as a
     * plain prop (not an emit) so ConfirmButton can detect whether the caller
     * handles failures or expects the inline alert fallback.
     */
    onError: Function as PropType<ConfirmButtonProps['onError']>,
    /** Visible label in the idle (armed-to-be-clicked) state. */
    label: childProp,
    /** Visible label in the armed state — the "click again to confirm" step. */
    confirmLabel: childProp,
    /** Visible label while `onConfirm` is pending. */
    pendingLabel: childProp,
    /** Accessible label in the armed state. */
    confirmAriaLabel: String as PropType<ConfirmButtonProps['confirmAriaLabel']>,
    /** Accessible label while `onConfirm` is pending. */
    pendingAriaLabel: String as PropType<ConfirmButtonProps['pendingAriaLabel']>,
    /**
     * Seconds before the armed state auto-disarms back to idle; `0` disables
     * auto-disarm.
     */
    disarmSeconds: {
      type: Number as PropType<ConfirmButtonProps['disarmSeconds']>,
      default: 4,
    },
    /** Disable the control entirely (idle and confirming states). */
    disabled: {
      type: Boolean as PropType<ConfirmButtonProps['disabled']>,
      default: false,
    },
    /** data-mol-id for the button (all states share one element). */
    testId: String as PropType<ConfirmButtonProps['testId']>,
    color: String as PropType<ConfirmButtonProps['color']>,
    size: String as PropType<ConfirmButtonProps['size']>,
    variant: String as PropType<ConfirmButtonProps['variant']>,
    className: String as PropType<ConfirmButtonProps['className']>,
    style: [String, Object] as PropType<ConfirmButtonProps['style']>,
  },
  setup(props, { attrs, slots, expose }) {
    const cm = getClassMap()
    const { t } = useTranslation()
    const element = useElementRef<HTMLButtonElement>(expose)
    const phase = ref<ConfirmPhase>('idle')
    const errorMessage = ref<string | null>(null)
    let disarmTimer: ReturnType<typeof setTimeout> | null = null

    const disarm = (): void => {
      if (disarmTimer) clearTimeout(disarmTimer)
      disarmTimer = null
      phase.value = 'idle'
    }

    // The disarm timer: set when armed (and disarmSeconds > 0), cleared on
    // every phase/disarmSeconds change — exactly React's effect + cleanup.
    watch([phase, () => props.disarmSeconds], () => {
      if (disarmTimer) {
        clearTimeout(disarmTimer)
        disarmTimer = null
      }
      if (phase.value === 'armed' && props.disarmSeconds > 0) {
        disarmTimer = setTimeout(disarm, props.disarmSeconds * 1000)
      }
    })

    const layer = new OverlayLayer()
    watch(
      [phase, element],
      ([current, node]) => {
        const target = { current: node }
        layer.sync({
          open: current === 'armed',
          kind: 'popover',
          surface: target,
          anchor: target,
          dismissKey: true,
          onDismiss: disarm,
        })
      },
      { flush: 'post' },
    )

    onUnmounted(() => {
      if (disarmTimer) clearTimeout(disarmTimer)
      layer.release()
    })

    const handleClick = async (): Promise<void> => {
      if (phase.value === 'idle') {
        errorMessage.value = null
        phase.value = 'armed'
        return
      }
      if (phase.value === 'pending') return
      errorMessage.value = null
      phase.value = 'pending'
      try {
        await props.onConfirm()
      } catch (error) {
        if (props.onError) {
          props.onError(error)
        } else {
          const message =
            error instanceof Error && error.message.trim()
              ? error.message.trim()
              : t(
                  'ui.form.submitError',
                  {},
                  { defaultValue: 'Unable to submit. Please try again.' },
                )
          errorMessage.value = message
        }
      } finally {
        phase.value = 'idle'
      }
    }

    return () => {
      const label = props.label ?? slots.label?.()
      const confirmLabel = props.confirmLabel ?? slots.confirmLabel?.()
      const pendingLabel = props.pendingLabel ?? slots.pendingLabel?.()

      const defaultConfirmText = t('confirmButton.confirm', {}, { defaultValue: 'Confirm?' })
      const defaultPendingText = t('confirmButton.pending', {}, { defaultValue: 'Working…' })
      const visibleLabel =
        phase.value === 'pending'
          ? (pendingLabel ?? defaultPendingText)
          : phase.value === 'armed'
            ? (confirmLabel ?? defaultConfirmText)
            : (renderedDefaultChildren(slots.default, props.children) ?? label)

      const rawAttrs = restAttrs(attrs)
      const idleAriaLabel =
        typeof rawAttrs['aria-label'] === 'string' ? rawAttrs['aria-label'] : undefined
      const effectiveAriaLabel =
        phase.value === 'pending'
          ? (props.pendingAriaLabel ??
            (idleAriaLabel
              ? `${typeof pendingLabel === 'string' ? pendingLabel : defaultPendingText} — ${idleAriaLabel}`
              : undefined))
          : phase.value === 'armed'
            ? (props.confirmAriaLabel ??
              (idleAriaLabel
                ? `${typeof confirmLabel === 'string' ? confirmLabel : defaultConfirmText} — ${idleAriaLabel}`
                : undefined))
            : idleAriaLabel

      const button = h(
        'button',
        {
          ...rawAttrs,
          ref: element,
          type: 'button',
          onClick: () => {
            void handleClick()
          },
          disabled: props.disabled || phase.value === 'pending',
          'aria-live': 'polite',
          ...(effectiveAriaLabel !== undefined ? { 'aria-label': effectiveAriaLabel } : {}),
          'data-state': phase.value,
          'data-testid': props.testId,
          class: cm.cn(
            cm.button({
              color: phase.value === 'armed' ? 'error' : (props.color ?? 'primary'),
              size: props.size,
              variant: props.variant,
            }),
            ...classOf(props.className, attrs),
          ),
          style: styleOf(props.style, attrs),
        },
        [visibleLabel],
      )

      return [
        button,
        errorMessage.value
          ? h('span', { role: 'alert', class: cm.formError }, errorMessage.value)
          : null,
      ]
    }
  },
})
