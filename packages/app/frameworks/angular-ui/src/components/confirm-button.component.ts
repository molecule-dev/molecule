/**
 * ConfirmButton component (React parity).
 *
 * @module
 */

import {
  Component,
  effect,
  ElementRef,
  type EmbeddedViewRef,
  inject,
  type OnDestroy,
  signal,
  TemplateRef,
  ViewChild,
  ViewContainerRef,
} from '@angular/core'

import {
  MolPlacement,
  placeContent,
  setElementPresent,
  type SlotReader,
  usePlacement,
  useTranslation,
} from '@molecule/app-angular'
import { OverlayLayer } from '@molecule/app-overlay-dom'
import type { ButtonVariant, ColorVariant, Size, UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'

import { type HasElement, hostElement } from '../utilities/element.js'
import { asTemplate, isGiven, nodeText } from '../utilities/node-value.js'
import { styleText } from '../utilities/style.js'
import { MolTemplateOutlet } from './template-outlet.directive.js'

/**
 * Props for {@link ConfirmButton} (React's `ConfirmButtonProps`, in Angular's
 * form).
 *
 * The three labels are node-valued in React; here each is a
 * `string | number | TemplateRef<unknown>` input, and a caller may project the
 * same label as `[slot=label]` / `[slot=confirmLabel]` / `[slot=pendingLabel]`
 * instead. The button members React keeps from `ButtonProps` (`variant`,
 * `color`, `size`, `className`, `style`, `testId`, `automationId`,
 * `disabled`) are all accepted here too.
 */
export interface ConfirmButtonProps {
  /** Content projected as the idle button label. */
  children?: unknown
  /**
   * Fired ONLY on the confirming (second) click — i.e. when the action
   * actually commits. While the returned promise is pending the button stays
   * in its confirming state and ignores further clicks. If the promise rejects,
   * `onError` is called when provided; otherwise ConfirmButton renders an
   * inline `role="alert"` message so destructive failures never vanish silently.
   */
  onConfirm?: () => void | Promise<void>
  /**
   * Optional error handler invoked if {@link ConfirmButtonProps.onConfirm} rejects.
   * When omitted, rejected confirmations display an inline accessible alert next
   * to the button.
   */
  onError?: (error: unknown) => void
  /** Visible label in the idle (armed-to-be-clicked) state. */
  label?: string | number | TemplateRef<unknown>
  /** Visible label in the armed state (defaults to a localized "Confirm?"). */
  confirmLabel?: string | number | TemplateRef<unknown>
  /** Visible label while {@link ConfirmButtonProps.onConfirm} is pending. */
  pendingLabel?: string | number | TemplateRef<unknown>
  /** Accessible label in the armed state. */
  confirmAriaLabel?: string
  /** Accessible label while {@link ConfirmButtonProps.onConfirm} is pending. */
  pendingAriaLabel?: string
  /** Accessible label in the idle state. */
  ariaLabel?: string
  /** Seconds before the armed state auto-disarms (`0` disables auto-disarm). */
  disarmSeconds?: number
  /** Disables the control entirely (idle and confirming states). */
  disabled?: boolean
  /** `data-testid` for the button. */
  testId?: string
  /** Extra classes joined onto the button classes. */
  className?: string
  /** Inline style object (React camelCase). */
  style?: Record<string, unknown>
  /** Button variant (passed through to the button classes). */
  variant?: ButtonVariant
  /** Button color; the armed state always shows the error color. */
  color?: ColorVariant
  /** Button size. */
  size?: Size
  /** `data-mol-id` automation id (React's `automationId`). */
  automationId?: string
}

/**
 * ConfirmButton component.
 *
 * The host is the `<button>` itself (`button[mol-confirm-button]`). Each label
 * is a node-valued input (`label`, `confirmLabel`, `pendingLabel`) or the
 * matching projected slot (`[slot=label]`, `[slot=confirmLabel]`,
 * `[slot=pendingLabel]`); each capture span stays detached from the DOM and
 * the visible phase's projected children are moved onto the button — React
 * renders exactly one label and no wrapper element. When neither the input nor
 * the slot for the armed/pending phase is given, the localized default text
 * renders instead (React's `confirmLabel ?? t(…)`).
 */
@Component({
  selector: 'button[mol-confirm-button]',
  standalone: true,
  hostDirectives: [MolPlacement],
  imports: [MolTemplateOutlet],
  inputs: [
    'children',
    'variant',
    'color',
    'size',
    'onConfirm',
    'onError',
    'label',
    'confirmLabel',
    'pendingLabel',
    'confirmAriaLabel',
    'pendingAriaLabel',
    'ariaLabel: aria-label',
    'disarmSeconds',
    'disabled',
    'testId',
    'className',
    'style',
    'automationId',
    'dataMolId: data-mol-id',
  ],
  host: {
    '[attr.type]': '"button"',
    '(click)': 'handleClick()',
    '[disabled]': 'disabled || phase() === "pending"',
    '[attr.aria-live]': '"polite"',
    '[attr.aria-label]': 'effectiveAriaLabel()',
    '[attr.data-state]': 'phase()',
    '[attr.data-testid]': 'testId',
    '[attr.data-mol-id]': 'molId()',
    '[class]': 'classes()',
    '[style]': 'hostStyle()',
  },
  template: `@if (phase() === 'armed' && !hasConfirmLabel() && !isGiven(confirmLabel)) {
      Confirm?
    }
    @if (phase() === 'pending' && !hasPendingLabel() && !isGiven(pendingLabel)) {
      Working…
    }
    @if (phase() === 'armed' && isGiven(confirmLabel)) {
      <ng-container [molTemplateOutlet]="asTemplate(confirmLabel)"></ng-container
      >{{ nodeText(confirmLabel) }}
    }
    @if (phase() === 'pending' && isGiven(pendingLabel)) {
      <ng-container [molTemplateOutlet]="asTemplate(pendingLabel)"></ng-container
      >{{ nodeText(pendingLabel) }}
    }
    <span #childrenSlot
      ><ng-content>
        @if (children != null) {
          <ng-container [molTemplateOutlet]="asTemplate(children)"></ng-container
          >{{ nodeText(children) }}
        }
      </ng-content></span
    ><span #labelSlot>
      @if (phase() === 'idle' && isGiven(label)) {
        <ng-container [molTemplateOutlet]="asTemplate(label)"></ng-container>{{ nodeText(label) }}
      }
      <ng-content select="[slot=label]"></ng-content></span
    ><span #confirmSlot><ng-content select="[slot=confirmLabel]"></ng-content></span
    ><span #pendingSlot><ng-content select="[slot=pendingLabel]"></ng-content></span
    ><ng-template #errorAlert
      ><span role="alert" [class]="cm().formError">{{ errorMessage() }}</span></ng-template
    >`,
})
export class ConfirmButton implements OnDestroy, HasElement<HTMLButtonElement> {
  /** Content supplied as an input when the consumer projects no children. */
  children?: unknown
  /** Button variant (passed through to the button classes). */
  variant?: ConfirmButtonProps['variant']
  /** Button color; the armed state always shows the error color. */
  color?: ConfirmButtonProps['color']
  /** Button size. */
  size?: ConfirmButtonProps['size']
  /**
   * The confirm callback (React's `onConfirm` prop). Fired ONLY on the
   * confirming (second) click; while the returned promise is pending the
   * button stays in its confirming state and ignores further clicks.
   */
  onConfirm?: ConfirmButtonProps['onConfirm']
  /**
   * Optional error handler invoked if {@link onConfirm} rejects. When omitted,
   * rejected confirmations render an inline accessible alert next to the button.
   */
  onError?: ConfirmButtonProps['onError']
  /** Visible label in the idle state (React's `label` node value). */
  label?: ConfirmButtonProps['label']
  /** Visible label in the armed state (React's `confirmLabel` node value). */
  confirmLabel?: ConfirmButtonProps['confirmLabel']
  /** Visible label while the confirm callback is pending. */
  pendingLabel?: ConfirmButtonProps['pendingLabel']
  /** Accessible label in the armed state. */
  confirmAriaLabel?: ConfirmButtonProps['confirmAriaLabel']
  /** Accessible label while the confirm callback is pending. */
  pendingAriaLabel?: ConfirmButtonProps['pendingAriaLabel']
  /** Accessible label in the idle state (`aria-label`). */
  ariaLabel?: ConfirmButtonProps['ariaLabel']
  /** Seconds before the armed state auto-disarms (`0` disables auto-disarm). */
  disarmSeconds?: ConfirmButtonProps['disarmSeconds'] = 4
  /** Disables the control entirely (idle and confirming states). */
  disabled?: ConfirmButtonProps['disabled'] = false
  /** `data-testid` for the button. */
  testId?: ConfirmButtonProps['testId']
  /** `data-mol-id` automation id (React's `automationId`). */
  automationId?: ConfirmButtonProps['automationId']
  /** A `data-mol-id` given as a plain rest attribute (React's `rootProps` precedence). */
  dataMolId?: string
  /** Extra classes joined onto the button classes. */
  className?: ConfirmButtonProps['className']
  /** Inline style object (React camelCase). */
  style?: ConfirmButtonProps['style']

  /** Template helpers (templates see only class members). */
  readonly asTemplate = asTemplate
  /** Renders a plain-string/number node value. */
  readonly nodeText = nodeText
  /** Whether a node-valued prop was given. */
  readonly isGiven = isGiven

  /** The label slot capture span (kept out of the DOM). */
  @ViewChild('labelSlot') labelSlot?: ElementRef<HTMLSpanElement>
  /** Composed idle content, shown before falling back to the label. */
  @ViewChild('childrenSlot') childrenSlot?: ElementRef<HTMLSpanElement>
  /** The armed-state label capture span. */
  @ViewChild('confirmSlot') confirmSlot?: ElementRef<HTMLSpanElement>
  /** The pending-state label capture span. */
  @ViewChild('pendingSlot') pendingSlot?: ElementRef<HTMLSpanElement>
  /** Template for the inline failure alert rendered as a sibling after the button. */
  @ViewChild('errorAlert', { read: TemplateRef, static: true })
  private errorAlert?: TemplateRef<unknown>

  /** Whether the armed label slot carries content (a signal the template reads). */
  readonly hasConfirmLabel = signal(false)
  /** Whether the pending label slot carries content (a signal the template reads). */
  readonly hasPendingLabel = signal(false)

  /** The current phase: idle → armed → pending → idle. */
  readonly phase = signal<'idle' | 'armed' | 'pending'>('idle')
  /** The inline alert text shown when `onConfirm` rejects without an `onError` callback. */
  readonly errorMessage = signal<string | null>(null)

  private readonly el: ElementRef<HTMLButtonElement> = inject(ElementRef)
  private readonly vcr = inject(ViewContainerRef, { optional: true })
  private readonly i18n = useTranslation()
  /** The element a caller's ref receives: the host `<button>`. */
  readonly element = hostElement(this.el)
  private disarmTimer: ReturnType<typeof setTimeout> | null = null
  private readonly layer = new OverlayLayer()
  private errorView?: EmbeddedViewRef<unknown>
  private destroyed = false

  /**
   * Arms the auto-disarm timer for the armed phase (React's `useEffect` on
   * `[phase, disarmSeconds]`).
   */
  constructor() {
    usePlacement((hasContent) => this.syncLabels(hasContent))
    effect(() => {
      if (this.disarmTimer) {
        clearTimeout(this.disarmTimer)
        this.disarmTimer = null
      }
      const disarmSeconds = this.disarmSeconds ?? 4
      const armed = this.phase() === 'armed'
      const target = { current: this.el.nativeElement }
      this.layer.sync({
        open: armed,
        kind: 'popover',
        surface: target,
        anchor: target,
        dismissKey: true,
        onDismiss: () => this.disarm(),
      })
      if (armed && disarmSeconds > 0) {
        this.disarmTimer = setTimeout(() => {
          this.disarmTimer = null
          this.phase.set('idle')
        }, disarmSeconds * 1000)
      }
    })
  }

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * Computes the button class list (the armed state shows the error color).
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(
      this.cm().button({
        color: this.phase() === 'armed' ? 'error' : (this.color ?? 'primary'),
        size: this.size,
        variant: this.variant,
      }),
      this.className,
    )
  }

  /**
   * Serializes the inline style.
   * @returns The style attribute text.
   */
  hostStyle(): string | null {
    return styleText(this.style)
  }

  /**
   * Computes the accessible label across idle, armed, and pending phases.
   * @returns The `aria-label` attribute value, or undefined when none is supplied.
   */
  effectiveAriaLabel(): string | undefined {
    const phase = this.phase()
    const idleLabel = this.ariaLabel
    if (phase === 'pending') {
      if (this.pendingAriaLabel !== undefined) return this.pendingAriaLabel
      if (!idleLabel) return undefined
      const prefix = typeof this.pendingLabel === 'string' ? this.pendingLabel : 'Working…'
      return `${prefix} — ${idleLabel}`
    }
    if (phase === 'armed') {
      if (this.confirmAriaLabel !== undefined) return this.confirmAriaLabel
      if (!idleLabel) return undefined
      const prefix = typeof this.confirmLabel === 'string' ? this.confirmLabel : 'Confirm?'
      return `${prefix} — ${idleLabel}`
    }
    return idleLabel
  }

  /**
   * The `data-mol-id` value (`automationId` wins over a rest `data-mol-id`).
   * @returns The attribute value.
   */
  molId(): string | undefined {
    return (
      this.automationId ??
      this.dataMolId ??
      this.el.nativeElement.getAttribute('data-mol-id') ??
      undefined
    )
  }

  /**
   * React's click handler: idle arms, armed commits (awaiting the callback),
   * pending ignores.
   */
  private async handleClick(): Promise<void> {
    const current = this.phase()
    if (current === 'idle') {
      this.setErrorMessage(null)
      this.phase.set('armed')
      return
    }
    if (current === 'pending') return
    this.setErrorMessage(null)
    this.phase.set('pending')
    try {
      await this.onConfirm?.()
    } catch (error) {
      if (this.onError) {
        this.onError(error)
      } else {
        const message =
          error instanceof Error && error.message.trim()
            ? error.message.trim()
            : this.i18n.t(
                'ui.form.submitError',
                {},
                { defaultValue: 'Unable to submit. Please try again.' },
              )
        this.setErrorMessage(message)
      }
    } finally {
      this.phase.set('idle')
    }
  }

  /**
   * Updates the inline failure alert rendered as a sibling after the button.
   *
   * @param message - The failure message to announce, or `null` to remove the alert.
   */
  private setErrorMessage(message: string | null): void {
    this.errorMessage.set(message)
    if (this.destroyed) return
    if (message === null) {
      this.errorView?.destroy()
      this.errorView = undefined
      return
    }
    if (!this.errorView && this.vcr && this.errorAlert) {
      this.errorView = this.vcr.createEmbeddedView(this.errorAlert)
    }
    this.errorView?.markForCheck()
  }

  /**
   * React's `disarm`: cancels the timer and returns to idle.
   */
  private disarm(): void {
    if (this.disarmTimer) {
      clearTimeout(this.disarmTimer)
      this.disarmTimer = null
    }
    this.phase.set('idle')
  }

  /** The slot whose content is currently shown on the button. */
  private visibleFrom: HTMLSpanElement | null = null

  /**
   * Shows exactly the visible phase's projected children on the button —
   * React renders exactly one label and no wrapper element.
   *
   * @param hasContent - Reads whether a slot has content.
   */
  private syncLabels(hasContent: SlotReader): void {
    this.hasConfirmLabel.set(hasContent(this.confirmSlot?.nativeElement))
    this.hasPendingLabel.set(hasContent(this.pendingSlot?.nativeElement))
    const idleSlot = hasContent(this.childrenSlot?.nativeElement)
      ? this.childrenSlot
      : this.labelSlot
    for (const span of [this.childrenSlot, this.labelSlot, this.confirmSlot, this.pendingSlot])
      setElementPresent(span?.nativeElement, false)
    const phase = this.phase()
    const target =
      phase === 'idle'
        ? (idleSlot?.nativeElement ?? null)
        : phase === 'armed' && this.hasConfirmLabel()
          ? (this.confirmSlot?.nativeElement ?? null)
          : phase === 'pending' && this.hasPendingLabel()
            ? (this.pendingSlot?.nativeElement ?? null)
            : null
    this.showSlot(target)
  }

  /**
   * Shows one slot's projected children on the button, parking whatever
   * another slot was showing back inside its capture span.
   *
   * @param span - The capture span to show (null parks everything).
   */
  private showSlot(span: HTMLSpanElement | null): void {
    const host = this.el.nativeElement
    if (span === this.visibleFrom) return
    if (this.visibleFrom) placeContent(this.visibleFrom, null)
    this.visibleFrom = span
    if (!span) return
    placeContent(span, host)
  }

  /** Clears the auto-disarm timer and inline alert view (React's unmount cleanup). */
  ngOnDestroy(): void {
    this.destroyed = true
    this.errorView?.destroy()
    this.errorView = undefined
    this.layer.release()
    if (this.disarmTimer) clearTimeout(this.disarmTimer)
  }
}
