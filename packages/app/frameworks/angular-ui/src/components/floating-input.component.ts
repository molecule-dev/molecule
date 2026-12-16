/**
 * FloatingInput component (React parity).
 *
 * @module
 */

import {
  type AfterViewChecked,
  type AfterViewInit,
  Component,
  ElementRef,
  EventEmitter,
  inject,
  type OnInit,
  Output,
  signal,
  ViewChild,
} from '@angular/core'

import type {
  FieldAlign,
  FocusEventHandler,
  KeyboardEventHandler,
  UIClassMap,
} from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'

import type { HasElement } from '../utilities/element.js'
import { nextInstanceId } from '../utilities/ids.js'
import { adoptHostDataMolId, moveRestAttributes } from '../utilities/rest-attrs.js'

/**
 * FloatingInput component.
 *
 * The host is the `span.floatingInputWrapper` React renders; the input and
 * its floating label sit adjacent with no whitespace (both are inline
 * elements, so a space would draw). Works controlled (`value`) and
 * uncontrolled (internal state seeded from `defaultValue`).
 */
@Component({
  selector: 'span[mol-floating-input]',
  standalone: true,
  inputs: [
    'type',
    'name',
    'disabled',
    'required',
    'placeholder',
    'align',
    'className',
    'value',
    'defaultValue',
    'id',
    'automationId',
    'dataMolId: data-mol-id',
    'onFocus',
    'onBlur',
    'onKeyDown',
  ],
  host: {
    '[class]': 'cm().floatingInputWrapper',
  },
  template: `<input
      [attr.type]="type ?? null"
      [attr.name]="name ?? null"
      [attr.id]="inputId()"
      [attr.placeholder]="placeholder"
      [disabled]="isDisabled()"
      [attr.required]="isRequired() ? '' : null"
      [class]="classes()"
      [attr.value]="currentValue()"
      [attr.data-mol-id]="molId()"
      (input)="handleInput($event)"
      (change)="stopPropagation($event)"
      (focusin)="onFocus?.($event)"
      (focusout)="onBlur?.($event)"
      (keydown)="onKeyDown?.($event)"
      #inputEl
    />
    @if (placeholder) {
      <label [attr.for]="inputId()" [class]="cm().floatingLabel">{{ placeholder }}</label>
    }`,
})
export class FloatingInput
  implements OnInit, AfterViewInit, AfterViewChecked, HasElement<HTMLInputElement>
{
  /** Input type attribute. */
  type?: string
  /** Form field name attribute. */
  name?: string
  /** Whether the input is disabled (accepts boolean binding or static HTML attribute). */
  disabled?: boolean | ''
  /** Whether the input is required (accepts boolean binding or static HTML attribute). */
  required?: boolean | ''
  /** Placeholder text, also rendered as the floating label. */
  placeholder?: string
  /** Horizontal text alignment inside the input (default `'center'`). */
  align?: FieldAlign
  /** Extra classes joined onto the input classes. */
  className?: string
  /** Controlled value. */
  value?: string
  /** Uncontrolled initial value (seeds the internal state). */
  defaultValue?: string
  /** Explicit input id. */
  id?: string
  /** `data-mol-id` automation id (React's `automationId`). */
  automationId?: string
  /** A `data-mol-id` given as a plain rest attribute (React's `rootProps` precedence). */
  dataMolId?: string

  /** React's `onFocus`, which React spreads onto the <input>: its `currentTarget` is that element. */
  onFocus?: FocusEventHandler
  /** React's `onBlur`, which React spreads onto the <input>: its `currentTarget` is that element. */
  onBlur?: FocusEventHandler
  /** React's `onKeyDown`, which React spreads onto the <input>: its `currentTarget` is that element. */
  onKeyDown?: KeyboardEventHandler

  /** Fires the raw `input` event (React's text-input onChange). */
  @Output() readonly change = new EventEmitter<Event>()

  /** Emits the typed text on each input event. */
  @Output() readonly valueChange = new EventEmitter<string>()

  /** The native input (React's `...rest` spread target). */
  private inputEl?: ElementRef<HTMLInputElement>
  /** The native input view query; also feeds the caller's ref element. */
  @ViewChild('inputEl')
  set inputElQuery(ref: ElementRef<HTMLInputElement> | undefined) {
    this.inputEl = ref
    this.inner.set(ref?.nativeElement ?? null)
  }

  private readonly inner = signal<HTMLInputElement | null>(null)
  /** The element a caller's ref receives: the native `<input>`. */
  readonly element = this.inner.asReadonly()

  private readonly host = inject(ElementRef)
  /** The per-instance id used when the caller gives none (React's `useId`). */
  private readonly generatedId = nextInstanceId()
  private internalValue = ''
  /** The `data-mol-id` a caller bound on the host (React spreads it onto the input). */
  private externalMolId: string | undefined

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * The input id (`id` or a stable generated id; the DOM normalizer renumbers
   * generated ids in order of appearance, like React's `useId`).
   * @returns The id value.
   */
  inputId(): string {
    return this.id || this.generatedId
  }

  /**
   * The `data-mol-id` value (`automationId` wins over a rest `data-mol-id`).
   * @returns The attribute value.
   */
  molId(): string | undefined {
    return this.automationId ?? this.dataMolId ?? this.externalMolId
  }

  /** Whether the input is disabled (handles `[disabled]="true"` and static `disabled`). */
  isDisabled(): boolean {
    return this.disabled === true || this.disabled === ''
  }

  /** Whether the input is required (handles `[required]="true"` and static `required`). */
  isRequired(): boolean {
    return this.required === true || this.required === ''
  }

  /**
   * Computes the input class list.
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(
      this.cm().input({ hasLabel: true, align: this.align ?? 'center' }),
      this.cm().floatingInput,
      this.className,
    )
  }

  /**
   * The rendered value: the controlled `value`, else the internal state
   * (seeded from `defaultValue`, updated by typing when uncontrolled).
   * @returns The value string.
   */
  currentValue(): string {
    return this.value !== undefined ? String(this.value) : this.internalValue
  }

  /**
   * React's onChange: the raw `input` event, with the internal state updated
   * when uncontrolled and the controlled value restored afterwards. The
   * native change event never reaches the host (its `change` output binding
   * would record it a second time).
   *
   * @param event - The native input event.
   */
  handleInput(event: Event): void {
    event.stopPropagation()
    const input = event.currentTarget
    if (!(input instanceof HTMLInputElement)) return
    if (this.value === undefined) this.internalValue = input.value
    this.change.emit(event)
    this.valueChange.emit(input.value)
    if (this.value !== undefined && input.value !== String(this.value))
      input.value = String(this.value)
  }

  /**
   * Swallows the native change event (React's onChange already fired on the
   * input event).
   *
   * @param event - The native change event.
   */
  stopPropagation(event: Event): void {
    event.stopPropagation()
  }

  /**
   * Seeds the internal state (inputs are set by now, and the template's
   * value binding evaluates only after this hook).
   */
  ngOnInit(): void {
    this.internalValue = String(this.defaultValue ?? '')
  }

  /**
   * Moves rest attributes (`type`, `name`, `disabled`, `readOnly`,
   * `maxLength`, aria/data) onto the input, where React's `{...props}`
   * spread puts them.
   */
  ngAfterViewInit(): void {
    this.adoptHostMolId()
    moveRestAttributes(this.host.nativeElement, this.inputEl?.nativeElement)
  }

  /**
   * Puts a `data-mol-id` bound on the host onto the input in the pass that bound it (the host
   * attribute is written after this component's view is checked).
   */
  ngAfterViewChecked(): void {
    this.adoptHostMolId()
  }

  /** Takes a `data-mol-id` off the host and keeps it for the input's binding. */
  private adoptHostMolId(): void {
    adoptHostDataMolId(
      this.host.nativeElement,
      this.inputEl?.nativeElement,
      (id) => {
        this.externalMolId = id
      },
      () => this.molId(),
    )
  }
}
