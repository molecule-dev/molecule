/**
 * OptimisticToggleButton component (React parity): a server-backed boolean
 * button that changes its label immediately and saves in order.
 *
 * @module
 */

import {
  Component,
  type DoCheck,
  ElementRef,
  inject,
  type OnDestroy,
  signal,
  type TemplateRef,
  ViewChild,
} from '@angular/core'

import {
  MolPlacement,
  placeContent,
  setElementPresent,
  type SlotReader,
  usePlacement,
} from '@molecule/app-angular'
import type { ButtonVariant, ColorVariant, Size, UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'

import { type HasElement, hostElement } from '../utilities/element.js'
import { nextInstanceId } from '../utilities/ids.js'
import { asTemplate, nodeText } from '../utilities/node-value.js'
import type { OptimisticValue, OptimisticValueState } from '../utilities/optimistic-value.js'
import { createOptimisticValue } from '../utilities/optimistic-value.js'
import { styleText } from '../utilities/style.js'
import { MolTemplateOutlet } from './template-outlet.directive.js'

/**
 * Props for {@link OptimisticToggleButton} (React's
 * `OptimisticToggleButtonProps`, in Angular's form).
 *
 * The labels and icons are node-valued in React; here each is a
 * `string | number | TemplateRef<unknown>` input, and the labels may also be
 * projected as `[slot=activeLabel]` / `[slot=inactiveLabel]` (icons as
 * `[slot=leftIcon]` / `[slot=rightIcon]`).
 */
export interface OptimisticToggleButtonProps {
  /** Custom content shown in place of the active or inactive label. */
  children?: unknown
  /** Explicit accessible name for the button. */
  'aria-label'?: string
  /** Element naming the button. */
  'aria-labelledby'?: string
  /** The loaded server value. */
  value: boolean
  /** Saves the desired boolean and returns the server-confirmed boolean. */
  commit: (desired: boolean) => Promise<boolean>
  /** Label when the displayed value is true. */
  activeLabel: string | number | TemplateRef<unknown>
  /** Label when the displayed value is false. */
  inactiveLabel: string | number | TemplateRef<unknown>
  /** Receives a failed save after the controller has restored the confirmed value. */
  onError?: (error: unknown) => void
  /** Button variant. */
  variant?: ButtonVariant
  /** Button color. */
  color?: ColorVariant
  /** Button size. */
  size?: Size
  /** Whether the button stretches to fill its container. */
  fullWidth?: boolean
  /** Left icon (node value). */
  leftIcon?: string | number | TemplateRef<unknown>
  /** Right icon (node value). */
  rightIcon?: string | number | TemplateRef<unknown>
  /** Extra classes. */
  className?: string
  /** Inline style object (React camelCase). */
  style?: Record<string, unknown>
  /** `data-testid`. */
  testId?: string
  /** Disables the button (permissions, never a pending save). */
  disabled?: boolean
  /** `data-mol-id` automation id (React's `automationId`). */
  automationId?: string
}

/**
 * OptimisticToggleButton component.
 *
 * The host is the `<button>` itself (`button[mol-optimistic-toggle-button]`),
 * exactly React's root (it renders `Button`). The two labels are node-valued
 * props, projected as `[slot=activeLabel]` / `[slot=inactiveLabel]`; exactly
 * one is shown, moved onto the button with no wrapper, matching React's
 * `{toggle.value ? activeLabel : inactiveLabel}`.
 */
@Component({
  selector: 'button[mol-optimistic-toggle-button]',
  standalone: true,
  hostDirectives: [MolPlacement],
  imports: [MolTemplateOutlet],
  inputs: [
    'children',
    'value',
    'commit',
    'activeLabel',
    'inactiveLabel',
    'onError',
    'variant',
    'color',
    'size',
    'fullWidth',
    'leftIcon',
    'rightIcon',
    'className',
    'style',
    'testId',
    'disabled',
    'automationId',
    'dataMolId: data-mol-id',
  ],
  host: {
    // `value` is the loaded server state, which React keeps off the <button>; Angular would also keep
    // a static `value="…"` on the host as the button's form value.
    '[attr.value]': 'null',
    '[class]': 'classes()',
    '[style]': 'hostStyle()',
    '[attr.type]': '"button"',
    '[attr.data-mol-id]': 'molId()',
    '[attr.data-testid]': 'testId',
    '[disabled]': 'disabled',
    '[attr.aria-pressed]': 'state().value ? "true" : "false"',
    '[attr.aria-busy]': 'state().pending ? "true" : "false"',
    '(click)': 'handleClick()',
  },
  template: `<span #leftSlot [class]="cm().buttonIconLeft"
      ><ng-content select="[slot=leftIcon]"></ng-content
      ><ng-container [molTemplateOutlet]="asTemplate(leftIcon)"></ng-container
      >{{ nodeText(leftIcon) }}</span
    ><span #activeSlot
      ><ng-content select="[slot=activeLabel]"></ng-content
      ><ng-container [molTemplateOutlet]="asTemplate(activeLabel)"></ng-container
      >{{ nodeText(activeLabel) }}</span
    ><span #inactiveSlot
      ><ng-content select="[slot=inactiveLabel]"></ng-content
      ><ng-container [molTemplateOutlet]="asTemplate(inactiveLabel)"></ng-container
      >{{ nodeText(inactiveLabel) }}</span
    ><span #childrenSlot
      ><ng-content>
        @if (children != null) {
          <ng-container [molTemplateOutlet]="asTemplate(children)"></ng-container
          >{{ nodeText(children) }}
        }
      </ng-content></span
    ><span #accessibleSlot [attr.id]="labelId" [class]="cm().srOnly"></span
    ><span #rightSlot [class]="cm().buttonIconRight"
      ><ng-content select="[slot=rightIcon]"></ng-content
      ><ng-container [molTemplateOutlet]="asTemplate(rightIcon)"></ng-container
      >{{ nodeText(rightIcon) }}</span
    >`,
})
export class OptimisticToggleButton implements DoCheck, OnDestroy, HasElement<HTMLButtonElement> {
  /** Content supplied as an input when the consumer projects no children. */
  children?: unknown
  /** The loaded server value. */
  value: OptimisticToggleButtonProps['value'] = false
  /** Saves the desired boolean and returns the server-confirmed boolean. */
  commit?: OptimisticToggleButtonProps['commit']
  /** Label when the displayed value is true (node-valued prop). */
  activeLabel!: OptimisticToggleButtonProps['activeLabel']
  /** Label when the displayed value is false (node-valued prop). */
  inactiveLabel!: OptimisticToggleButtonProps['inactiveLabel']
  /** Receives a failed save after the controller has restored the last confirmed value. */
  onError?: OptimisticToggleButtonProps['onError']
  /** Button variant. */
  variant?: OptimisticToggleButtonProps['variant']
  /** Button color. */
  color?: OptimisticToggleButtonProps['color']
  /** Button size. */
  size?: OptimisticToggleButtonProps['size']
  /** Whether the button stretches to fill its container. */
  fullWidth?: OptimisticToggleButtonProps['fullWidth'] = false
  /** Left icon (node-valued prop). */
  leftIcon?: OptimisticToggleButtonProps['leftIcon']
  /** Right icon (node-valued prop). */
  rightIcon?: OptimisticToggleButtonProps['rightIcon']
  /** Extra classes. */
  className?: OptimisticToggleButtonProps['className']
  /** Inline style object (React camelCase). */
  style?: OptimisticToggleButtonProps['style']
  /** `data-testid`. */
  testId?: OptimisticToggleButtonProps['testId']
  /** Disables the button (permissions, never a pending save). */
  disabled?: OptimisticToggleButtonProps['disabled'] = false
  /** `data-mol-id` automation id (React's `automationId`; default `optimistic-toggle`). */
  automationId?: OptimisticToggleButtonProps['automationId']
  /** A `data-mol-id` given as a plain rest attribute (React's `rootProps` precedence). */
  dataMolId?: string

  /** Template helpers (templates see only class members). */
  readonly asTemplate = asTemplate
  /** Renders a plain-string/number node value. */
  readonly nodeText = nodeText

  /** The optimistic controller. */
  private readonly controller: OptimisticValue<boolean>
  /** The controller state (a signal so the zoneless view re-checks on every publish). */
  readonly state = signal<OptimisticValueState<boolean>>({
    value: false,
    pending: false,
    error: null,
  })

  /** The left icon wrapper. */
  @ViewChild('leftSlot') leftSlot?: ElementRef<HTMLSpanElement>
  /** The active-label capture span. */
  @ViewChild('activeSlot') activeSlot?: ElementRef<HTMLSpanElement>
  /** The inactive-label capture span. */
  @ViewChild('inactiveSlot') inactiveSlot?: ElementRef<HTMLSpanElement>
  /** Composed visible button content. */
  @ViewChild('childrenSlot') childrenSlot?: ElementRef<HTMLSpanElement>
  /** Hidden action label when the caller provides custom button content. */
  @ViewChild('accessibleSlot') accessibleSlot?: ElementRef<HTMLSpanElement>
  /** Stable target for the button's accessible name. */
  readonly labelId = nextInstanceId()
  /** The right icon wrapper. */
  @ViewChild('rightSlot') rightSlot?: ElementRef<HTMLSpanElement>

  private readonly host: ElementRef<HTMLButtonElement> = inject(ElementRef)
  /** The element a caller's ref receives: the host `<button>`. */
  readonly element = hostElement(this.host)
  private unsubscribe?: () => void
  private lastReceived = false
  private hasLeft = false
  private hasRight = false
  private defaultName?: { attribute: string; value: string }

  /** Creates the optimistic controller and mirrors its state into the signal. */
  constructor() {
    this.controller = createOptimisticValue<boolean>({
      value: this.value,
      commit: (next) => this.commit?.(next) ?? Promise.resolve(next),
      onError: (error) => this.onError?.(error),
    })
    this.unsubscribe = this.controller.subscribe((next) => this.state.set({ ...next }))
    this.state.set(this.controller.getState())
    usePlacement((hasContent) => this.reconcile(hasContent))
  }

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * Computes the button class list.
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(
      this.cm().button({
        variant: this.variant ?? 'solid',
        color: this.color ?? 'primary',
        size: this.size ?? 'md',
        fullWidth: this.fullWidth,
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
   * The `data-mol-id` value: `automationId`, else a rest `data-mol-id`, else
   * the React default `optimistic-toggle`.
   * @returns The attribute value.
   */
  molId(): string {
    return (
      this.automationId ??
      this.dataMolId ??
      this.host.nativeElement.getAttribute('data-mol-id') ??
      'optimistic-toggle'
    )
  }

  /** Flips the displayed value and saves the newest desired value. */
  handleClick(): void {
    this.controller.update((current) => !current)
  }

  /**
   * Reads slot presence and takes the label capture spans out of the DOM,
   * then shows the visible label.
   *
   * @param hasContent - Reads whether a slot has content.
   */
  private reconcile(hasContent: SlotReader): void {
    this.hasLeft = hasContent(this.leftSlot?.nativeElement)
    this.hasRight = hasContent(this.rightSlot?.nativeElement)
    const composed = this.children != null || hasContent(this.childrenSlot?.nativeElement)
    setElementPresent(this.childrenSlot?.nativeElement, false)
    setElementPresent(this.activeSlot?.nativeElement, false)
    setElementPresent(this.inactiveSlot?.nativeElement, false)
    setElementPresent(this.leftSlot?.nativeElement, this.hasLeft)
    setElementPresent(this.rightSlot?.nativeElement, this.hasRight)
    const active = this.state().value
    const stateLabel = active ? this.activeSlot : this.inactiveSlot
    const label = active ? this.activeLabel : this.inactiveLabel
    const hasLabel =
      composed && (typeof label === 'string' || hasContent(stateLabel?.nativeElement))
    const needsHiddenLabel = this.syncDefaultName(hasLabel, label)
    const accessibleSlot = this.accessibleSlot?.nativeElement
    setElementPresent(accessibleSlot, needsHiddenLabel)
    const shown = composed ? this.childrenSlot : stateLabel
    for (const slot of [this.activeSlot, this.inactiveSlot, this.childrenSlot]) {
      if (slot !== shown) {
        placeContent(
          slot?.nativeElement,
          needsHiddenLabel && slot === stateLabel ? (accessibleSlot ?? null) : null,
        )
      }
    }
    placeContent(
      shown?.nativeElement,
      this.host.nativeElement,
      accessibleSlot ?? this.rightSlot?.nativeElement ?? null,
    )
  }

  /**
   * Takes a newer server value the way React's effect does (only when it
   * differs from the last one received).
   */
  ngDoCheck(): void {
    if (this.value !== this.lastReceived) {
      this.lastReceived = this.value
      this.controller.sync(this.value)
    }
  }

  /** Stops mirroring controller state into the signal (unmount). */
  ngOnDestroy(): void {
    this.unsubscribe?.()
  }

  /**
   * Leaves caller-bound ARIA attributes in control of the button's name.
   * @param hasLabel - Whether composed content replaces a rendered action label.
   * @param label - The current action's input value, if supplied as a prop.
   * @returns Whether the label's nodes should be placed in the hidden naming element.
   */
  private syncDefaultName(hasLabel: boolean, label: unknown): boolean {
    const button = this.host.nativeElement
    const previous = this.defaultName
    const explicit = ['aria-label', 'aria-labelledby'].some((attribute) => {
      const current = button.getAttribute(attribute)
      return current !== null && (previous?.attribute !== attribute || previous.value !== current)
    })
    const name =
      hasLabel && !explicit
        ? typeof label === 'string'
          ? { attribute: 'aria-label', value: label }
          : { attribute: 'aria-labelledby', value: this.labelId }
        : undefined
    if (
      previous &&
      previous.attribute !== name?.attribute &&
      button.getAttribute(previous.attribute) === previous.value
    ) {
      button.removeAttribute(previous.attribute)
    }
    if (name && button.getAttribute(name.attribute) !== name.value)
      button.setAttribute(name.attribute, name.value)
    this.defaultName = name
    return name?.attribute === 'aria-labelledby'
  }
}
