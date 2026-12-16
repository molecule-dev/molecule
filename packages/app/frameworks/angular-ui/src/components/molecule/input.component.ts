/**
 * Angular Input UI component with UIClassMap-driven styling.
 *
 * @module
 */

import {
  ChangeDetectionStrategy,
  Component,
  EventEmitter,
  inject,
  Input,
  Output,
} from '@angular/core'
import { DomSanitizer, type SafeHtml } from '@angular/platform-browser'

import { useTranslation } from '@molecule/app-angular'
import type {
  FieldAlign,
  FieldLabelPosition,
  InputType,
  KitFieldChangeEvent,
  Size,
  UIClassMap,
} from '@molecule/app-ui'
import { fieldLayout, getClassMap, isFieldChangeEvent } from '@molecule/app-ui'

import { getIconSvg } from '../../utilities/icon-markup.js'
import { nextInstanceId } from '../../utilities/ids.js'

/**
 * Angular Input UI component with UIClassMap-driven styling.
 */
@Component({
  selector: 'mol-input',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '[attr.id]': 'null' },
  template: `
    <div [class]="field.root">
      @if (label && labelPosition === 'outside') {
        <label [attr.for]="inputId" [class]="labelClasses">
          {{ label }}
        </label>
      }
      <div [class]="field.inner">
        <input
          [type]="type"
          [id]="inputId"
          [name]="name"
          [value]="value"
          [placeholder]="placeholder"
          [disabled]="disabled"
          [required]="required"
          [readOnly]="readOnly"
          [attr.aria-invalid]="!!error"
          [attr.aria-describedby]="ariaDescribedBy"
          [class]="inputClasses"
          [style]="style"
          [attr.data-testid]="testId"
          [attr.maxlength]="maxLength"
          [attr.minlength]="minLength"
          [attr.pattern]="pattern"
          [attr.autocomplete]="autoComplete"
          (input)="emitFieldEvent(handleInput, $event)"
          (change)="emitFieldEvent(handleChange, $event)"
          (focus)="handleFocus.emit($event)"
          (blur)="handleBlur.emit($event)"
        />
        @if (insideLabel) {
          <label [attr.for]="inputId" [class]="insideLabelClasses">
            {{ label }}
          </label>
        }
        @if (clearable && value) {
          <div [class]="clearWrapperClasses">
            <button
              type="button"
              (click)="handleClear.emit()"
              [class]="cm.inputClearButton"
              [attr.aria-label]="clearAriaLabel"
            >
              <span [innerHTML]="clearIconSvg"></span>
            </button>
          </div>
        }
      </div>
      @if (error) {
        <p [id]="inputId + '-error'" [class]="formErrorClass">
          {{ error }}
        </p>
      }
      @if (hint && !error) {
        <p [id]="inputId + '-hint'" [class]="formHintClass">
          {{ hint }}
        </p>
      }
    </div>
  `,
})
/**
 * Molecule Input class.
 * @deprecated Use the React-named component `Input` instead.
 */
export class MoleculeInput {
  @Input() type: InputType = 'text'
  @Input() size: Size = 'md'
  @Input() align?: FieldAlign
  @Input() label?: string
  @Input() labelPosition: FieldLabelPosition = 'inside'
  @Input() error?: string
  @Input() hint?: string
  @Input() clearable = false
  @Input() clearLabel?: string
  @Input() className?: string
  @Input() style?: Record<string, string>
  @Input() testId?: string
  @Input() disabled = false
  @Input() required = false
  @Input() readOnly = false
  @Input() value?: string | number
  @Input() placeholder?: string
  @Input() name?: string
  @Input() id?: string
  @Input() maxLength?: number
  @Input() minLength?: number
  @Input() pattern?: string
  @Input() autoComplete?: string

  private readonly generatedId = nextInstanceId()

  @Output() handleInput = new EventEmitter<Event & KitFieldChangeEvent>()
  @Output() handleChange = new EventEmitter<Event & KitFieldChangeEvent>()
  @Output() handleFocus = new EventEmitter<FocusEvent>()
  @Output() handleBlur = new EventEmitter<FocusEvent>()
  @Output() handleClear = new EventEmitter<void>()

  /** Delivers the native event while its field targets are available. */
  emitFieldEvent(output: EventEmitter<Event & KitFieldChangeEvent>, event: Event): void {
    if (isFieldChangeEvent(event)) output.emit(event)
  }

  /**
   * Reactive translation, read in the injection context. Its `t` reads the
   * locale, so the view re-renders the text on a locale switch (the static `t`
   * does not).
   */
  private readonly i18n = useTranslation()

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
   * Computes the accessible clear button label.
   * @returns The localized aria-label for the clear button.
   */
  get clearAriaLabel(): string {
    return this.clearLabel || this.i18n.t('ui.input.clear', undefined, { defaultValue: 'Clear' })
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
   * Resolves the input element ID.
   * @returns The explicit id or this instance's stable fallback.
   */
  get inputId(): string {
    return this.id || this.generatedId
  }

  /**
   * Computes the aria-describedby attribute value.
   * @returns The ID of the describing element, or null if none.
   */
  get ariaDescribedBy(): string | null {
    if (this.error) return `${this.inputId}-error`
    if (this.hint) return `${this.inputId}-hint`
    return null
  }

  /** Whether the label renders inside the top-left of the input field. */
  get insideLabel(): boolean {
    return !!this.label && this.labelPosition === 'inside'
  }

  /**
   * Computes the CSS classes for the outside input label.
   * @returns The label class name string.
   */
  get labelClasses(): string {
    return this.cm.cn(this.cm.label({ required: this.required }), this.cm.labelBlock)
  }

  /**
   * Computes the CSS classes for the inside input label.
   * @returns The inside label class name string.
   */
  get insideLabelClasses(): string {
    return this.cm.cn(
      this.cm.fieldLabelInside({ size: this.size, required: this.required, error: !!this.error }),
      this.clearable && this.cm.inputPadRight,
    )
  }

  /**
   * Computes the CSS classes for the clear button wrapper.
   * @returns The clear button wrapper class name string.
   */
  get clearWrapperClasses(): string {
    return this.cm.cn(this.cm.inputClearButton, this.insideLabel && this.cm.inputAdornmentLabeled)
  }

  /**
   * Computes the combined CSS classes for the input element.
   * @returns The input class name string.
   */
  get inputClasses(): string {
    return this.cm.cn(
      this.cm.input({
        error: !!this.error,
        size: this.size,
        align: this.align,
        hasLabel: this.insideLabel,
      }),
      this.clearable && this.cm.inputPadRight,
      this.className,
    )
  }

  private readonly sanitizer = inject(DomSanitizer)

  /**
   * Generates the SVG markup for the clear button icon.
   * @returns The sanitized SVG for the clear icon.
   */
  get clearIconSvg(): SafeHtml {
    return this.sanitizer.bypassSecurityTrustHtml(getIconSvg('x-mark', this.cm.iconSm))
  }
}
