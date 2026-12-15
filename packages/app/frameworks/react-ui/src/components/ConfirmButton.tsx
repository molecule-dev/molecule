/**
 * ConfirmButton component.
 *
 * @module
 */

import React, {
  forwardRef,
  type NamedExoticComponent,
  type RefAttributes,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'

import { useTranslation } from '@molecule/app-react'
import { slot } from '@molecule/app-react/render'
import type { ButtonProps, ElementHandle } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'
import { Pressable, registerInline, Text } from '@molecule/app-ui-react/elements'
import { useOverlayLayer } from '@molecule/app-ui-react/platform'

import { mergeRefs } from '../utilities/mergeRefs.js'
import { rootProps } from '../utilities/rootProps.js'

/**
 * Props for {@link ConfirmButton}.
 */
export interface ConfirmButtonProps extends Omit<
  ButtonProps,
  'onConfirm' | Exclude<keyof React.DOMAttributes<ElementHandle>, 'children'>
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
   * Optional error handler invoked if {@link onConfirm} rejects. When omitted,
   * rejected confirmations display an inline accessible alert next to the button.
   */
  onError?: (error: unknown) => void
  /**
   * Visible label in the idle (armed-to-be-clicked) state.
   */
  label?: React.ReactNode
  /** Custom idle content in place of the label. */
  children?: React.ReactNode
  /**
   * Visible label in the armed state — the "click again to confirm" step.
   * Defaults to a localized "Confirm?" via the i18n bond.
   */
  confirmLabel?: React.ReactNode
  /**
   * Visible label while {@link onConfirm} is pending. Defaults to a
   * localized "Working…".
   */
  pendingLabel?: React.ReactNode
  /**
   * Accessible label in the armed state. When omitted and `aria-label` is set,
   * prefixes the caller's `aria-label` with the armed label so screen readers
   * announce the confirmation step instead of repeating the static idle label.
   */
  confirmAriaLabel?: string
  /**
   * Accessible label while {@link onConfirm} is pending. When omitted and
   * `aria-label` is set, prefixes the caller's `aria-label` with the pending label.
   */
  pendingAriaLabel?: string
  /**
   * Seconds before the armed state auto-disarms back to idle. Low-stakes
   * actions tolerate a long window; destructive ones should keep it short.
   * `0` disables auto-disarm (not recommended — a stray click then leaves
   * the button armed forever).
   */
  disarmSeconds?: number
  /**
   * Disable the control entirely (idle and confirming states).
   */
  disabled?: boolean
  /**
   * data-mol-id for the button (all states share one element).
   */
  testId?: string
}

/**
 * Two-step destructive-action button: the first click ARMS it ("Confirm?"),
 * the second commits. Auto-disarms after {@link ConfirmButtonProps.disarmSeconds}
 * (default 4s) so an armed-then-abandoned row can't surprise anyone later.
 *
 * Replaces the fleet's hand-rolled arm-confirm pattern (previously
 * reimplemented per app — button flips, dialogs, `window.confirm`, or worse,
 * nothing at all) with one accessible, touch-friendly implementation:
 * the whole button is the target (≥36px via the button CVA), the armed
 * state is announced through `aria-live`, and Escape disarms.
 *
 * @example
 * ```tsx
 * <ConfirmButton
 *   label="Delete"
 *   confirmLabel="Confirm delete?"
 *   onConfirm={() => deleteClient(client.id)}
 *   onError={(err) => setActionError(err instanceof Error ? err.message : 'Delete failed')}
 *   testId="client-delete"
 * />
 * ```
 */
export const ConfirmButton: NamedExoticComponent<
  ConfirmButtonProps & RefAttributes<ElementHandle>
> = forwardRef<ElementHandle, ConfirmButtonProps>(
  (
    {
      onConfirm,
      onError,
      label,
      children,
      confirmLabel,
      pendingLabel,
      confirmAriaLabel,
      pendingAriaLabel,
      disarmSeconds = 4,
      disabled,
      testId,
      className,
      color,
      size,
      variant,
      style,
      'aria-label': ariaLabel,
      ...rest
    },
    ref,
  ) => {
    const cm = getClassMap()
    const { t } = useTranslation()
    const [phase, setPhase] = useState<'idle' | 'armed' | 'pending'>('idle')
    const [errorMessage, setErrorMessage] = useState<string | null>(null)
    const disarmTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
    const surface = useRef<ElementHandle>(null)
    const setSurface = useMemo(() => mergeRefs(ref, surface), [ref])

    const disarm = (): void => {
      if (disarmTimer.current) clearTimeout(disarmTimer.current)
      disarmTimer.current = null
      setPhase('idle')
    }

    useEffect(
      () => () => {
        if (disarmTimer.current) clearTimeout(disarmTimer.current)
      },
      [],
    )

    useEffect(() => {
      if (phase !== 'armed' || disarmSeconds <= 0) return
      disarmTimer.current = setTimeout(disarm, disarmSeconds * 1000)
      return () => {
        if (disarmTimer.current) clearTimeout(disarmTimer.current)
      }
    }, [phase, disarmSeconds])

    useOverlayLayer({
      open: phase === 'armed',
      kind: 'popover',
      surface,
      anchor: surface,
      dismissKey: true,
      onDismiss: disarm,
    })

    const handleClick = async (): Promise<void> => {
      if (phase === 'idle') {
        setErrorMessage(null)
        setPhase('armed')
        return
      }
      if (phase === 'pending') return
      setErrorMessage(null)
      setPhase('pending')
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
          setErrorMessage(message)
        }
      } finally {
        setPhase('idle')
      }
    }

    const defaultConfirmText = t('confirmButton.confirm', {}, { defaultValue: 'Confirm?' })
    const defaultPendingText = t('confirmButton.pending', {}, { defaultValue: 'Working…' })
    const visibleLabel =
      phase === 'pending'
        ? (pendingLabel ?? defaultPendingText)
        : phase === 'armed'
          ? (confirmLabel ?? defaultConfirmText)
          : (slot(children) ?? label)

    const statePrefix =
      phase === 'pending'
        ? typeof visibleLabel === 'string'
          ? visibleLabel
          : defaultPendingText
        : phase === 'armed'
          ? typeof visibleLabel === 'string'
            ? visibleLabel
            : defaultConfirmText
          : undefined
    const effectiveAriaLabel =
      phase === 'pending'
        ? (pendingAriaLabel ?? (ariaLabel ? `${statePrefix} — ${ariaLabel}` : undefined))
        : phase === 'armed'
          ? (confirmAriaLabel ?? (ariaLabel ? `${statePrefix} — ${ariaLabel}` : undefined))
          : ariaLabel

    const button = (
      <Pressable
        as="button"
        ref={setSurface}
        type="button"
        onClick={() => void handleClick()}
        disabled={disabled || phase === 'pending'}
        aria-live="polite"
        aria-label={effectiveAriaLabel}
        data-state={phase}
        data-testid={testId}
        className={cm.cn(
          cm.button({ color: phase === 'armed' ? 'error' : (color ?? 'primary'), size, variant }),
          className,
        )}
        webStyle={style}
        {...rootProps(rest)}
      >
        {visibleLabel}
      </Pressable>
    )

    if (!errorMessage) return button

    return (
      <>
        {button}
        <Text as="span" role="alert" className={cm.formError}>
          {errorMessage}
        </Text>
      </>
    )
  },
)

ConfirmButton.displayName = 'ConfirmButton'

// A button sits in a line of text, as an inline-block button does on the web.
registerInline(ConfirmButton, () => 'box')
