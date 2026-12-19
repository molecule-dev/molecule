/**
 * Select component (React parity).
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
  Output,
  signal,
  ViewChild,
} from '@angular/core'

import { useTranslation } from '@molecule/app-angular'
import type {
  AriaBoolean,
  FieldAlign,
  FieldLabelPosition,
  FocusEventHandler,
  KeyboardEventHandler,
  KitFieldChangeEvent,
  Size,
  UIClassMap,
} from '@molecule/app-ui'
import { fieldLayout, getClassMap, isFieldChangeEvent } from '@molecule/app-ui'

import type { HasElement } from '../utilities/element.js'
import type { FormFieldContext } from '../utilities/form-field-context.js'
import { descriptionIds, fieldContext, FieldHostAria } from '../utilities/form-field-context.js'
import { nextInstanceId } from '../utilities/ids.js'
import { MolIconSvg, type ResolvedIcon, resolveIcon } from '../utilities/render-icon.js'
import {
  adoptHostDataMolId,
  moveRestAttributes,
  reapplyRestAttributes,
} from '../utilities/rest-attrs.js'
import { styleText } from '../utilities/style.js'

/** One select option (React's `SelectOption`). */
export interface SelectPropsOption {
  /** The option's value. */
  value: string
  /** The option's label. */
  label?: unknown
  /** Whether the option is disabled. */
  disabled?: boolean
  /** Group heading the option belongs to. */
  group?: string
}

/**
 * Select component.
 *
 * The host is the field's outer wrapper React renders (the shared field layout's
 * `root`, a flex column). React's select value is
 * written through the value PROPERTY (a `select` has no value attribute);
 * a controlled `value` is restored after a change exactly like React's
 * controlled-input state restore.
 */
@Component({
  selector: 'div[mol-select]',
  standalone: true,
  imports: [MolIconSvg],
  inputs: [
    'options',
    'value',
    'defaultValue',
    'size',
    'align',
    'label',
    'labelPosition',
    'multiple',
    'placeholder',
    'error',
    'hint',
    'externalDescription: aria-describedby',
    'externalInvalid: aria-invalid',
    'clearable',
    'className',
    'style',
    'testId',
    'disabled',
    'required',
    'name',
    'id',
    'automationId',
    'dataMolId: data-mol-id',
    'onFocus',
    'onBlur',
    'onKeyDown',
  ],
  host: {
    '[class]': 'field().root',
  },
  template: `@if (isOutsideLabel()) {
      <label
        [attr.for]="selectId()"
        [class]="cm().cn(cm().label({ required: !!required }), cm().labelBlock)"
        >{{ label }}</label
      >
    }
    <div [class]="field().inner">
      <select
        [attr.id]="selectId()"
        [attr.name]="name"
        [attr.multiple]="isMultiple() ? '' : null"
        [disabled]="disabled"
        [attr.required]="required ? '' : null"
        [attr.aria-invalid]="
          error || fieldContext()?.invalid ? true : (externalInvalid ?? hostAria.invalid() ?? false)
        "
        [attr.aria-describedby]="mergedDescribedBy()"
        [class]="classes()"
        [attr.style]="hostStyle()"
        [attr.data-testid]="testId"
        [attr.data-mol-id]="molId()"
        (change)="handleChange($event)"
        (focusin)="onFocus?.($event)"
        (focusout)="onBlur?.($event)"
        (keydown)="onKeyDown?.($event)"
        #selectEl
      >
        @if (placeholder) {
          <option value="" disabled>{{ placeholder }}</option>
        }
        @if (clearable && !placeholder) {
          <option value="">{{ clearText() }}</option>
        }
        @for (entry of optionGroups(); track $index) {
          @if (entry.group === '') {
            @for (option of entry.options; track option.value) {
              <option [attr.value]="option.value" [attr.disabled]="option.disabled ? '' : null">
                {{ option.label }}
              </option>
            }
          } @else {
            <optgroup [attr.label]="entry.group">
              @for (option of entry.options; track option.value) {
                <option [attr.value]="option.value" [attr.disabled]="option.disabled ? '' : null">
                  {{ option.label }}
                </option>
              }
            </optgroup>
          }
        }
      </select>
      @if (isInsideLabel()) {
        <label [attr.for]="selectId()" [class]="insideLabelClasses()">{{ label }}</label>
      }
      @if (!isMultiple()) {
        <div
          [class]="cm().cn(cm().inputRightElement, isInsideLabel() && cm().inputAdornmentLabeled)"
          [attr.style]="'pointer-events: none'"
        >
          <svg mol-icon [data]="chevron()" />
        </div>
      }
    </div>
    @if (error) {
      <p [attr.id]="describedBy()" [class]="cm().formError">{{ error }}</p>
    }
    @if (hint && !error) {
      <p [attr.id]="describedBy()" [class]="cm().formHint">{{ hint }}</p>
    }`,
})
export class Select implements AfterViewInit, AfterViewChecked, HasElement<HTMLSelectElement> {
  /** The options to render. */
  options?: SelectPropsOption[]
  /** Controlled value. */
  value?: string
  /** Uncontrolled initial value. */
  defaultValue?: string
  /** Select size. */
  size?: Size
  /** Text alignment. */
  align?: FieldAlign
  /** Field label. */
  label?: string
  /** Label placement (`'inside'` by default, `'outside'` for above the field). */
  labelPosition?: FieldLabelPosition
  /** Multi-select listbox mode. */
  multiple?: boolean | ''
  /** Placeholder option (disabled, empty value). */
  placeholder?: string
  /** Error message (associates via aria-describedby). */
  error?: string
  /** Hint text (shown without an error). */
  hint?: string
  /** Whether a "no selection" option is added (suppressed by a placeholder). */
  clearable?: boolean
  /** Extra classes joined onto the select classes. */
  className?: string
  /** Inline style object (React camelCase). */
  style?: Record<string, unknown>
  /** `data-testid` for the select. */
  testId?: string
  /** Disables the select. */
  disabled?: boolean
  /** Marks the select required (label styling). */
  required?: boolean
  /** Form field name. */
  name?: string
  /** Explicit select id. */
  id?: string
  /** `data-mol-id` automation id (React's `automationId`). */
  automationId?: string
  /** A `data-mol-id` given as a plain rest attribute (React's `rootProps` precedence). */
  dataMolId?: string

  /** React's `onFocus`, which React spreads onto the <select>: its `currentTarget` is that element. */
  onFocus?: FocusEventHandler
  /** React's `onBlur`, which React spreads onto the <select>: its `currentTarget` is that element. */
  onBlur?: FocusEventHandler
  /** React's `onKeyDown`, which React spreads onto the <select>: its `currentTarget` is that element. */
  onKeyDown?: KeyboardEventHandler

  /** Fires the raw `change` event (React's onChange). */
  @Output() readonly change = new EventEmitter<Event & KitFieldChangeEvent>()
  /** Fires the selected option's value. */
  @Output() readonly valueChange = new EventEmitter<string>()

  /** The native select (React's `...rest` spread target). */
  private selectEl?: ElementRef<HTMLSelectElement>
  /** The native select view query; also feeds the caller's ref element. */
  @ViewChild('selectEl')
  set selectElQuery(ref: ElementRef<HTMLSelectElement> | undefined) {
    this.selectEl = ref
    this.inner.set(ref?.nativeElement ?? null)
  }

  private readonly inner = signal<HTMLSelectElement | null>(null)
  /** The element a caller's ref receives: the native `<select>`. */
  readonly element = this.inner.asReadonly()

  private readonly host: ElementRef<HTMLElement> = inject(ElementRef)

  /** Stable fallback for label and feedback associations. */
  private readonly generatedId = nextInstanceId()

  /**
   * Reactive translation, read in the injection context. Its `t` reads the
   * locale, so the view re-renders the text on a locale switch (the static `t`
   * does not).
   */
  private readonly i18n = useTranslation()

  /** Additional description ids supplied by the caller. */
  externalDescription?: string | null
  /** Validation state supplied by the caller when no local or enclosing field error is shown. */
  externalInvalid?: AriaBoolean
  protected readonly hostAria = new FieldHostAria()
  /** The `data-mol-id` a caller bound on the host (React spreads it onto the select). */
  private externalMolId: string | undefined

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * The classes of the field's two wrappers, from the shared field layout: `root` for the
   * host, `inner` for the row that holds the control and its chevron.
   * @returns The outer wrapper's classes and the control row's classes.
   */
  field(): ReturnType<typeof fieldLayout> {
    return fieldLayout(this.cm())
  }

  /**
   * Uses the caller's id, the enclosing field's id, or this instance's fallback.
   * @returns The id value.
   */
  selectId(): string {
    // A standalone control without label or feedback may be named by an external label.
    const externalId = !this.label && !this.hint && !this.error ? this.name : undefined
    return this.id || this.fieldContext()?.id || externalId || this.generatedId
  }

  /**
   * The aria-describedby target (error or hint paragraph).
   * @returns The id or null.
   */
  describedBy(): string | null {
    const id = this.fieldContext()?.id === this.selectId() ? this.generatedId : this.selectId()
    return this.error ? `${id}-error` : this.hint ? `${id}-hint` : null
  }
  /**
   * The nearest enclosing `FormField` context (React's cloned props).
   * @returns The context, or null.
   */
  fieldContext(): FormFieldContext | null {
    return fieldContext(this.host.nativeElement)
  }

  /**
   * The final `aria-describedby`: a rest-provided value first, then the
   * enclosing FormField's error/hint target (React's cloneElement join).
   * @returns The attribute value, or null.
   */
  mergedDescribedBy(): string | null {
    return descriptionIds(
      this.externalDescription ?? this.hostAria.description(),
      this.fieldContext()?.describedBy,
      this.describedBy(),
    )
  }

  /** Whether the select renders as a multi-option listbox. */
  isMultiple(): boolean {
    return this.multiple === true || this.multiple === ''
  }

  /** Whether the label renders inside the field (the default for single selects). */
  isInsideLabel(): boolean {
    return !!this.label && this.labelPosition !== 'outside' && !this.isMultiple()
  }

  /** Whether the label renders above/outside the field. */
  isOutsideLabel(): boolean {
    return !!this.label && !this.isInsideLabel()
  }

  /**
   * Computes the select class list.
   * @returns The class string.
   */
  classes(): string {
    const multiple = this.isMultiple()
    return this.cm().cn(
      this.cm().select({
        error: !!this.error,
        size: this.size ?? 'md',
        align: this.align,
        hasLabel: this.isInsideLabel(),
        multiple,
      }),
      this.cm().selectNative,
      !multiple && this.align !== 'center' && this.cm().inputPadRight,
      this.className,
    )
  }

  /**
   * Computes the inside label class list.
   * @returns The class string.
   */
  insideLabelClasses(): string {
    return this.cm().cn(
      this.cm().fieldLabelInside({
        size: this.size ?? 'md',
        required: !!this.required,
        error: !!this.error,
      }),
      this.align !== 'center' && this.cm().inputPadRight,
      this.align === 'center' && this.cm().textCenter,
      this.align === 'right' && this.cm().textRight,
    )
  }

  /**
   * The clear option's label.
   * @returns The label text.
   */
  clearText(): string {
    return this.i18n.t('ui.select.clear', undefined, { defaultValue: '--' })
  }

  /**
   * The chevron glyph, classed like React's inline icon.
   * @returns The resolved icon.
   */
  chevron(): ResolvedIcon {
    return resolveIcon('chevron-down', this.cm().cn(this.cm().iconSm, this.cm().textMuted))
  }

  /**
   * Groups the options by their `group` property, preserving insertion order
   * (ungrouped options land under the `''` key, exactly like React's reduce).
   * @returns The ordered group entries.
   */
  optionGroups(): { group: string; options: SelectPropsOption[] }[] {
    const acc = new Map<string, SelectPropsOption[]>()
    for (const option of this.options ?? []) {
      const group = option.group || ''
      const list = acc.get(group)
      if (list) list.push(option)
      else acc.set(group, [option])
    }
    return [...acc.entries()].map(([group, options]) => ({ group, options }))
  }

  /**
   * Serializes the inline style for the select.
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
   * React's change handler: the raw event first, then the selected value; the
   * event never reaches the host, where the `change` output binding would
   * record it a second time. A controlled select is restored afterwards.
   *
   * @param event - The native change event.
   */
  handleChange(event: Event): void {
    if (!isFieldChangeEvent(event)) return
    event.stopPropagation()
    this.change.emit(event)
    this.valueChange.emit(event.target.value)
    this.applyValue(false)
  }

  /** Observes the parent's native attribute binding even when this component's inputs are unchanged. */
  ngDoCheck(): void {
    this.hostAria.read(this.host.nativeElement)
  }

  /**
   * Moves rest attributes onto the select and applies the initial value (a
   * select's value lives on the PROPERTY; the options must exist first).
   */
  ngAfterViewInit(): void {
    adoptHostDataMolId(
      this.host.nativeElement,
      this.selectEl?.nativeElement,
      (id) => {
        this.externalMolId = id
      },
      () => this.molId(),
    )
    moveRestAttributes(this.host.nativeElement, this.selectEl?.nativeElement, true)
    this.applyValue(true)
  }

  /**
   * Re-applies a controlled value after every check (React re-renders the
   * value prop whenever it changes), and moves a caller's re-bound rest
   * attribute (an accessible label following a locale switch) back onto the
   * select.
   */
  ngAfterViewChecked(): void {
    // Registering this view against the locale: a switch marks it for check,
    // so this hook runs and the reapply below moves the caller's re-bound
    // rest attribute onto the select. Without the read, zoneless change
    // detection never re-checks this view — the parent's re-bound
    // `[attr.aria-label]` would land on the host and stay there.
    void this.i18n.locale()
    adoptHostDataMolId(
      this.host.nativeElement,
      this.selectEl?.nativeElement,
      (id) => {
        this.externalMolId = id
      },
      () => this.molId(),
    )
    reapplyRestAttributes(this.host.nativeElement, this.selectEl?.nativeElement, {
      keepInvalid: true,
    })
    this.applyValue(false)
  }

  /**
   * Writes the value to the select: the controlled `value` through the value
   * property every check — but ONLY when an option carries it (a value with
   * no matching option leaves the default first-option selection, matching
   * React's goldens; the bare property setter would clear the selection) —
   * and the `defaultValue` at mount through the matching option's `selected`
   * attribute (React renders defaultSelected as the attribute). A `multiple`
   * select with neither prop renders with nothing selected.
   *
   * @param initial - Whether this is the mount pass.
   */
  private applyValue(initial: boolean): void {
    const select = this.selectEl?.nativeElement
    if (!select) return
    if (this.value !== undefined) {
      const next = String(this.value)
      if (select.value !== next && Array.from(select.options).some((o) => o.value === next))
        select.value = next
    } else if (initial) {
      if (this.defaultValue !== undefined) {
        const target = String(this.defaultValue)
        for (const option of Array.from(select.options)) {
          if (option.value === target) option.setAttribute('selected', '')
          else option.removeAttribute('selected')
        }
        if (select.value !== target) select.value = target
      } else if (select.multiple) {
        select.selectedIndex = -1
      }
    }
  }
}
