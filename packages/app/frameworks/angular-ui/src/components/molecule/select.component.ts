/**
 * Angular Select UI component with UIClassMap-driven styling.
 *
 * @module
 */

import { ChangeDetectionStrategy, Component, EventEmitter, Input, Output } from '@angular/core'

import type {
  FieldAlign,
  FieldLabelPosition,
  KitFieldChangeEvent,
  SelectOption,
  Size,
  UIClassMap,
} from '@molecule/app-ui'
import { fieldLayout, getClassMap, isFieldChangeEvent } from '@molecule/app-ui'

import { nextInstanceId } from '../../utilities/ids.js'

/**
 * Angular Select UI component with UIClassMap-driven styling.
 */
@Component({
  selector: 'mol-select',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '[attr.id]': 'null' },
  template: `
    <div [class]="field.root">
      @if (label && labelPosition === 'outside') {
        <label [attr.for]="selectId" [class]="labelClasses">
          {{ label }}
        </label>
      }
      <div [class]="field.inner">
        <select
          [id]="selectId"
          [name]="name"
          [value]="value"
          [disabled]="disabled"
          [required]="required"
          [attr.aria-invalid]="!!error"
          [attr.aria-describedby]="ariaDescribedBy"
          [class]="selectClasses"
          [attr.data-testid]="testId"
          (change)="onSelectChange($event)"
        >
          @if (placeholder) {
            <option value="" disabled>{{ placeholder }}</option>
          }
          @if (clearable) {
            <option value="">--</option>
          }
          @for (option of options; track option.value) {
            <option [value]="option.value" [disabled]="option.disabled">
              {{ option.label }}
            </option>
          }
        </select>
        @if (insideLabel) {
          <label [attr.for]="selectId" [class]="insideLabelClasses">
            {{ label }}
          </label>
        }
      </div>
      @if (error) {
        <p [id]="selectId + '-error'" [class]="formErrorClass">
          {{ error }}
        </p>
      }
      @if (hint && !error) {
        <p [id]="selectId + '-hint'" [class]="formHintClass">
          {{ hint }}
        </p>
      }
    </div>
  `,
})
/**
 * Molecule Select class.
 * @deprecated Use the React-named component `Select` instead.
 */
export class MoleculeSelect {
  @Input() options: SelectOption<string>[] = []
  @Input() value?: string
  @Input() size: Size = 'md'
  @Input() align?: FieldAlign
  @Input() label?: string
  @Input() labelPosition: FieldLabelPosition = 'inside'
  @Input() placeholder?: string
  @Input() error?: string
  @Input() hint?: string
  @Input() clearable = false
  @Input() className?: string
  @Input() testId?: string
  @Input() disabled = false
  @Input() required = false
  @Input() name?: string
  @Input() id?: string

  @Output() valueChange = new EventEmitter<string>()
  @Output() handleChange = new EventEmitter<Event & KitFieldChangeEvent>()

  private readonly generatedId = nextInstanceId()

  /**
   * Retrieves the current UI class map.
   * @returns The UIClassMap instance for styling.
   */
  get cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * The classes of the field's two wrappers, from the shared field layout: `root` for the
   * outer wrapper, `inner` for the row that holds the control.
   * @returns The outer wrapper's classes and the control row's classes.
   */
  get field(): ReturnType<typeof fieldLayout> {
    return fieldLayout(this.cm)
  }

  /**
   * Retrieves the CSS class for form error messages.
   * @returns The form error class name string.
   */
  get formErrorClass(): string {
    return this.cm.formError
  }

  /**
   * Retrieves the CSS class for form hint messages.
   * @returns The form hint class name string.
   */
  get formHintClass(): string {
    return this.cm.formHint
  }

  /**
   * Resolves the select element ID.
   * @returns The explicit id or this instance's stable fallback.
   */
  get selectId(): string {
    return this.id || this.generatedId
  }

  /**
   * Computes the aria-describedby attribute value.
   * @returns The ID of the describing element, or null if none.
   */
  get ariaDescribedBy(): string | null {
    if (this.error) return `${this.selectId}-error`
    if (this.hint) return `${this.selectId}-hint`
    return null
  }

  /** Whether the label renders inside the top-left of the select field. */
  get insideLabel(): boolean {
    return !!this.label && this.labelPosition === 'inside'
  }

  /**
   * Computes the CSS classes for the outside select label.
   * @returns The label class name string.
   */
  get labelClasses(): string {
    return this.cm.cn(this.cm.label({ required: this.required }), this.cm.labelBlock)
  }

  /**
   * Computes the CSS classes for the inside select label.
   * @returns The inside label class name string.
   */
  get insideLabelClasses(): string {
    return this.cm.cn(
      this.cm.fieldLabelInside({ size: this.size, required: this.required, error: !!this.error }),
      this.align !== 'center' && this.cm.inputPadRight,
      this.align === 'center' && this.cm.textCenter,
      this.align === 'right' && this.cm.textRight,
    )
  }

  /**
   * Computes the combined CSS classes for the select element.
   * @returns The select class name string.
   */
  get selectClasses(): string {
    return this.cm.cn(
      this.cm.select({
        error: !!this.error,
        size: this.size,
        align: this.align,
        hasLabel: this.insideLabel,
      }),
      this.cm.selectNative,
      this.className,
    )
  }

  /**
   * Handles select value change events.
   * @param event - The change event from the select element.
   */
  onSelectChange(event: Event): void {
    if (!isFieldChangeEvent(event)) return
    this.handleChange.emit(event)
    this.valueChange.emit(event.target.value)
  }
}
