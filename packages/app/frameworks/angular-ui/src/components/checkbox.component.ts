/**
 * Checkbox component (React parity).
 *
 * @module
 */

import {
  type AfterViewChecked,
  Component,
  ElementRef,
  EventEmitter,
  inject,
  Output,
  signal,
  ViewChild,
} from '@angular/core'

import { MolPlacement, setElementPresent, usePlacement } from '@molecule/app-angular'
import type {
  FocusEventHandler,
  KeyboardEventHandler,
  MouseEventHandler,
  Size,
  UIClassMap,
} from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'

import type { HasElement } from '../utilities/element.js'
import type { FormFieldContext } from '../utilities/form-field-context.js'
import { fieldContext } from '../utilities/form-field-context.js'
import { nextInstanceId } from '../utilities/ids.js'
import { adoptHostDataMolId, moveRestAttributes } from '../utilities/rest-attrs.js'
import { styleText } from '../utilities/style.js'
import { MolControlledChecked } from './controlled-checked.directive.js'

/**
 * Checkbox component.
 *
 * The host is the `div.formFieldWrapper` React renders. The error message is
 * programmatically associated with the input through `aria-describedby`;
 * the input is React's `...rest` spread target, so rest attributes move
 * there at view init.
 */
@Component({
  selector: 'div[mol-checkbox]',
  standalone: true,
  hostDirectives: [MolPlacement],
  imports: [MolControlledChecked],
  inputs: [
    'label',
    'checked',
    'indeterminate',
    'size',
    'error',
    'className',
    'style',
    'testId',
    'disabled',
    'name',
    'id',
    'defaultChecked',
    'automationId',
    'dataMolId: data-mol-id',
    'onClick',
    'onFocus',
    'onBlur',
    'onKeyDown',
  ],
  host: {
    '[class]': 'cm().formFieldWrapper',
  },
  template: `<label [class]="cm().controlLabel">
      <input
        type="checkbox"
        [attr.id]="checkboxId()"
        [attr.name]="name"
        [molChecked]="checked"
        [molDefaultChecked]="defaultChecked"
        [disabled]="disabled"
        [attr.data-state]="checked ? 'checked' : 'unchecked'"
        [attr.aria-invalid]="error || fieldContext()?.invalid ? 'true' : 'false'"
        [attr.aria-describedby]="mergedDescribedBy()"
        [class]="classes()"
        [attr.style]="hostStyle()"
        [attr.data-testid]="testId"
        [attr.data-mol-id]="molId()"
        (click)="handleClick($event)"
        (change)="handleChange($event)"
        (focusin)="onFocus?.($event)"
        (focusout)="onBlur?.($event)"
        (keydown)="onKeyDown?.($event)"
        #input
      />
      <span [class]="cm().cn(cm().controlText, disabled && cm().controlDisabled)" #labelSlot
        >{{ label }}<ng-content select="[slot=label]"></ng-content
      ></span>
    </label>
    @if (error) {
      <p [attr.id]="errorId()" [class]="cm().cn(cm().formError, cm().sp('mt', 1))">{{ error }}</p>
    }`,
})
export class Checkbox implements AfterViewChecked, HasElement<HTMLInputElement> {
  /** Checkbox label (text, or projected `[slot=label]` nodes). */
  label?: unknown
  /** Whether the checkbox is checked. */
  checked?: boolean
  /** Whether the checkbox renders the indeterminate state. */
  indeterminate?: boolean
  /** Checkbox size (kept for prop parity). */
  size?: Size
  /** Error message (renders and associates via aria-describedby). */
  error?: string
  /** Extra classes joined onto the checkbox classes. */
  className?: string
  /** Inline style object (React camelCase). */
  style?: Record<string, unknown>
  /** `data-testid` for the input. */
  testId?: string
  /** Disables the checkbox. */
  disabled?: boolean
  /** Form field name. */
  name?: string
  /** Explicit id (defaults to the name). */
  id?: string
  /** Uncontrolled initial checked state (renders as the checked attribute). */
  defaultChecked?: boolean
  /** `data-mol-id` automation id (React's `automationId`). */
  automationId?: string
  /** A `data-mol-id` given as a plain rest attribute (React's `rootProps` precedence). */
  dataMolId?: string

  /**
   * A caller's click handler (React's `onClick`, which React spreads onto the input). Runs
   * before `change`; its `preventDefault()` makes the browser restore the box.
   */
  onClick?: MouseEventHandler

  /** React's `onFocus`, which React spreads onto the <input>: its `currentTarget` is that element. */
  onFocus?: FocusEventHandler
  /** React's `onBlur`, which React spreads onto the <input>: its `currentTarget` is that element. */
  onBlur?: FocusEventHandler
  /** React's `onKeyDown`, which React spreads onto the <input>: its `currentTarget` is that element. */
  onKeyDown?: KeyboardEventHandler

  /** The genuine native `change` event. */
  @Output() readonly change = new EventEmitter<Event>()
  /** Fires with the new checked state. */
  @Output() readonly checkedChange = new EventEmitter<boolean>()

  /** The native input (React's `...rest` spread target). */
  private input?: ElementRef<HTMLInputElement>
  /** The native input view query; also feeds the caller's ref element. */
  @ViewChild('input')
  set inputQuery(ref: ElementRef<HTMLInputElement> | undefined) {
    this.input = ref
    this.inner.set(ref?.nativeElement ?? null)
  }

  private readonly inner = signal<HTMLInputElement | null>(null)
  /** The element a caller's ref receives: the native `<input>`. */
  readonly element = this.inner.asReadonly()
  /** The label text wrapper. */
  @ViewChild('labelSlot') labelSlot?: ElementRef<HTMLSpanElement>

  private readonly host: ElementRef<HTMLElement> = inject(ElementRef)

  /** The per-instance id used when the caller gives no `id` or `name` (React's `useId`). */
  private readonly generatedId = nextInstanceId()
  /** The `aria-describedby` the caller spread onto the host (React's rest). */
  private restDescribedBy: string | null = null
  /** Whether the rest-describedby value was captured. */
  private restDescribedByCaptured = false
  /** The `data-mol-id` a caller bound on the host (React spreads it onto the input). */
  private externalMolId: string | undefined
  private hasLabel = false
  private syncIndeterminate = false

  /** Applies React's `{!!label && <span>}` label condition. */
  constructor() {
    usePlacement((hasContent) => {
      this.hasLabel = !!this.label || hasContent(this.labelSlot?.nativeElement)
      setElementPresent(this.labelSlot?.nativeElement, this.hasLabel)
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
   * The id of the label-side element (`id` or `name`).
   * @returns The id value or undefined.
   */
  checkboxId(): string | undefined {
    return this.id || this.fieldContext()?.id || this.name
  }

  /**
   * The error message id (a stable generated id, renumbered consistently by
   * the DOM normalizer like React's `useId`).
   * @returns The error element id.
   */
  errorId(): string {
    return `${this.checkboxId() ?? this.generatedId}-error`
  }

  /**
   * The nearest enclosing `FormField` context (React's cloned props).
   * @returns The context, or null.
   */
  fieldContext(): FormFieldContext | null {
    return fieldContext(this.host.nativeElement)
  }

  /**
   * The final `aria-describedby`: the enclosing FormField's error/hint
   * target, then this checkbox's own error (React's cloneElement join).
   * @returns The attribute value, or null.
   */
  mergedDescribedBy(): string | null {
    return (
      this.fieldContext()?.describedBy ??
      this.restDescribedBy ??
      (this.error ? this.errorId() : null)
    )
  }

  /**
   * Computes the checkbox class list.
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(this.cm().checkbox({ error: !!this.error }), this.className)
  }

  /**
   * Serializes the inline style for the input.
   * @returns The style attribute text.
   */
  hostStyle(): string | null {
    return styleText(this.style)
  }

  /**
   * The `data-mol-id` value (`automationId` wins over a rest `data-mol-id`).
   * @returns The attribute value.
   */
  molId(): string | undefined {
    return this.automationId ?? this.dataMolId ?? this.externalMolId
  }

  /**
   * React's checkbox `onChange` fires on the checkbox's CLICK event (React's
   * change-event plugin maps checkbox/radio changes to the click), so the
   * click event object is what callers receive.
   *
   * @param event - The native click event.
   */
  handleClick(event: MouseEvent): void {
    this.onClick?.(event)
    this.justClicked = true
    this.emitChange(event)
    queueMicrotask(() => (this.justClicked = false))
  }

  /**
   * A native change that did not come from this tick's click (a synthetic
   * `dispatchEvent`) is forwarded like React would; the event never reaches
   * the host, where the `change` output binding would record it twice. A
   * CONTROLLED checkbox (`checked` prop given) is restored to the prop value
   * afterwards, exactly like React's controlled-input state restore.
   *
   * @param event - The native change event.
   */
  handleChange(event: Event): void {
    event.stopPropagation()
    if (!this.justClicked) this.emitChange(event)
    if (this.checked !== undefined && this.input) this.input.nativeElement.checked = !!this.checked
  }

  private justClicked = false

  /** Reports the checkbox change and its new checked state. */
  private emitChange(event: Event): void {
    const next = this.input?.nativeElement.checked
    this.change.emit(event)
    if (next !== undefined) this.checkedChange.emit(next)
  }

  /**
   * Applies the indeterminate DOM flag (a property, not an attribute).
   */
  ngAfterViewChecked(): void {
    const input = this.input?.nativeElement
    if (input) {
      if (!this.restDescribedByCaptured) {
        this.restDescribedBy = this.host.nativeElement.getAttribute('aria-describedby')
        this.restDescribedByCaptured = true
      }
      adoptHostDataMolId(
        this.host.nativeElement,
        input,
        (id) => {
          this.externalMolId = id
        },
        () => this.molId(),
      )
      moveRestAttributes(this.host.nativeElement, input)
      if (this.syncIndeterminate !== !!this.indeterminate) {
        input.indeterminate = !!this.indeterminate
        this.syncIndeterminate = !!this.indeterminate
      }
    }
  }
}
