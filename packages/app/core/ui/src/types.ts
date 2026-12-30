/**
 * UI component interfaces for molecule.dev.
 *
 * Provides standardized prop interfaces for common UI components
 * that can be implemented by different UI libraries (styled-components,
 * Tailwind, Ionic, etc.).
 *
 * IMPORTANT: This module is FRAMEWORK-AGNOSTIC. It uses pure TypeScript
 * types that work with React, Vue, Angular, Svelte, or any other framework.
 * Framework-specific implementations should extend these interfaces.
 *
 * @module
 */

import type {
  CheckFieldProps,
  DotPulseMotion,
  ElementProps,
  ElementRole,
  FormSubmitMeta,
  TextFieldProps,
  UIClassMapNativeSplit,
} from './elements.js'
import type { KitFieldChangeEvent } from './field-change.js'
import type { OverlayTarget } from './overlay.js'
import type { UIClassMapPrimitives } from './primitives.js'

// ============================================================================
// FRAMEWORK-AGNOSTIC BASE TYPES
// ============================================================================

/**
 * Framework-agnostic CSS properties.
 * Mirrors React.CSSProperties but without React dependency.
 */
export interface CSSProperties {
  [key: string]: string | number | undefined
}

/**
 * Framework-agnostic child content.
 * Use `unknown` to allow any framework's node type (ReactNode, VNode, etc.).
 */
export type Children = unknown

/**
 * The event a web UI kit hands a component's handler: the members shared by the web kits. React's kit
 * passes React's event (so `stopPropagation()` stops React parent handlers), the other web kits pass the DOM event;
 * both satisfy this type. A handler that needs a member only one of them has (`nativeEvent`, `composedPath()`,
 * `isComposing`) takes the component's ref element (see {@link BaseProps}) and listens on it.
 *
 * `type` is left out on purpose: kits report different event types for the same moment (a text field's
 * `onChange` is React's `'change'` and the DOM's `'input'`).
 */
export interface KitEvent {
  /** The element the event started on. */
  readonly target: EventTarget | null
  /** The element of the component the handler was passed to. */
  readonly currentTarget: EventTarget | null
  /** Whether a handler already called {@link KitEvent.preventDefault}. */
  readonly defaultPrevented: boolean
  /** Cancels the browser's default action (a form's submit, a checkbox's toggle). */
  preventDefault(): void
  /** Stops handlers of ancestor components of the same kit. */
  stopPropagation(): void
}

/** The modifier keys held during a mouse or keyboard event. */
export interface KitModifierKeys {
  /** Alt (Option) was held. */
  readonly altKey: boolean
  /** Control was held. */
  readonly ctrlKey: boolean
  /** Meta (Command, Windows) was held. */
  readonly metaKey: boolean
  /** Shift was held. */
  readonly shiftKey: boolean
}

/** A mouse event as every kit hands it to a handler. */
export interface KitMouseEvent extends KitEvent, KitModifierKeys {
  /** The button that changed state (0 main, 1 auxiliary, 2 secondary). */
  readonly button: number
  /** The buttons held, as a bit mask. */
  readonly buttons: number
  /** The pointer's x position in the viewport. */
  readonly clientX: number
  /** The pointer's y position in the viewport. */
  readonly clientY: number
  /** The pointer's x position in the document. */
  readonly pageX: number
  /** The pointer's y position in the document. */
  readonly pageY: number
  /** The click count of a click event. */
  readonly detail: number
  /** The element the pointer came from or went to, for enter and leave events. */
  readonly relatedTarget: EventTarget | null
}

/** A keyboard event as every kit hands it to a handler. */
export interface KitKeyboardEvent extends KitEvent, KitModifierKeys {
  /** The key's value (`'Enter'`, `'a'`). */
  readonly key: string
  /** The physical key (`'KeyA'`). */
  readonly code: string
  /** Whether the key is held down and auto-repeating. */
  readonly repeat: boolean
}

/** A focus event as every kit hands it to a handler. */
export interface KitFocusEvent extends KitEvent {
  /** The element losing focus (on focus) or gaining it (on blur). */
  readonly relatedTarget: EventTarget | null
}

/**
 * Framework-agnostic event handler. An unannotated handler's event is `E`. It is declared as a
 * method (as React types its own handlers), so TypeScript compares its parameter both ways: a
 * handler written for the event a kit passes, such as `(event: Event) => void` on the Vue, Solid,
 * Svelte and Angular kits or `(event: React.ChangeEvent<HTMLInputElement>) => void` on React's,
 * is accepted too.
 *
 * @param event - The event, as the kit hands it (see {@link KitEvent}).
 */
export type EventHandler<E extends KitEvent = KitEvent> = {
  handle(event: E): void
}['handle']

/**
 * Framework-agnostic mouse event handler.
 */
export type MouseEventHandler = EventHandler<KitMouseEvent>

/**
 * Framework-agnostic keyboard event handler.
 */
export type KeyboardEventHandler = EventHandler<KitKeyboardEvent>

/**
 * Framework-agnostic focus event handler.
 */
export type FocusEventHandler = EventHandler<KitFocusEvent>

/**
 * Framework-agnostic change event handler.
 */
export type ChangeEventHandler = EventHandler<KitEvent>

/**
 * Framework-agnostic form event handler.
 */
export type FormEventHandler = EventHandler<KitEvent>

/**
 * Base props shared by all components.
 *
 * Ref element: a component that renders one main element gives the caller that element, the one
 * that takes `className` and `style`. Each UI kit hands it over in its framework's own way: React
 * and Solid a `ref`, Vue a template ref's `$el`, Svelte `bind:ref`, Angular the component's
 * `element()` signal. It is empty while the element is not rendered (a closed Tooltip, Dropdown or
 * Modal). A component's own doc names the element when it is not the outermost one.
 */
export interface BaseProps {
  /**
   * Additional CSS class name(s).
   */
  className?: string

  /**
   * Inline styles.
   */
  style?: CSSProperties

  /**
   * Test ID for automated testing.
   */
  testId?: string

  /**
   * Automation ID for AI agents and E2E tests. Maps to the `data-mol-id`
   * HTML attribute. Use `molId()` from `./automation.js` to generate
   * semantic IDs. (Tooling only — screen readers do not expose `data-*`
   * attributes; accessible names come from labels/`aria-*`.)
   */
  automationId?: string

  /**
   * Disables the controls the component renders: a disabled Button, Input, Textarea, Select,
   * Checkbox, Switch, RadioGroup, Tabs, Accordion or Pagination takes no input, a disabled
   * Dropdown never opens, and a disabled Card never calls `onClick` (an interactive one is
   * announced as disabled and leaves the tab order). A component that renders no control
   * (Badge, Spinner, Skeleton, a layout box) ignores it.
   */
  disabled?: boolean
}

/**
 * Base props for HTML elements.
 * Framework bindings should extend this with framework-specific attributes.
 */
export interface HTMLElementProps extends BaseProps, Pick<ElementProps, 'lang'> {
  id?: string
  title?: string
  tabIndex?: number
  role?: ElementRole
  'aria-label'?: string
  'aria-labelledby'?: string
  'aria-describedby'?: string
  'aria-hidden'?: boolean
  'aria-disabled'?: boolean
  'aria-expanded'?: boolean
  'aria-selected'?: boolean
  'aria-checked'?: boolean | 'mixed'
  'aria-pressed'?: boolean | 'mixed'
  'aria-invalid'?: boolean
  'aria-required'?: boolean
  'aria-readonly'?: boolean
  'aria-busy'?: boolean
  'aria-live'?: 'off' | 'polite' | 'assertive'
  onClick?: MouseEventHandler
  onDoubleClick?: MouseEventHandler
  onMouseEnter?: MouseEventHandler
  onMouseLeave?: MouseEventHandler
  onFocus?: FocusEventHandler
  onBlur?: FocusEventHandler
  onKeyDown?: KeyboardEventHandler
  onKeyUp?: KeyboardEventHandler
  onKeyPress?: KeyboardEventHandler
}

/**
 * Base props for input elements.
 */
export interface InputElementProps extends HTMLElementProps {
  name?: string
  value?: string | number | readonly string[]
  defaultValue?: string | number | readonly string[]
  placeholder?: string
  required?: boolean
  readOnly?: boolean
  autoFocus?: boolean
  autoComplete?: string
  maxLength?: number
  minLength?: number
  pattern?: string
  inputMode?: 'text' | 'decimal' | 'numeric' | 'tel' | 'search' | 'email' | 'url'
  /** Web change event. Prefer the control's value callback for shared web and native code. */
  onChange?: ChangeEventHandler
  onInput?: FormEventHandler
}

/**
 * Base props for button elements.
 */
export interface ButtonElementProps extends HTMLElementProps {
  /**
   * Defaults to `'button'` in every framework binding, so a button never submits a
   * form by accident. A form's primary action must set `type="submit"`: Enter then
   * submits the form, and tests that select `button[type="submit"]` find it.
   */
  type?: 'button' | 'submit' | 'reset'
  name?: string
  value?: string
  form?: string
}

/**
 * Base props for textarea elements.
 */
export interface TextareaElementProps extends HTMLElementProps {
  name?: string
  value?: string
  defaultValue?: string
  placeholder?: string
  required?: boolean
  readOnly?: boolean
  autoFocus?: boolean
  rows?: number
  cols?: number
  maxLength?: number
  minLength?: number
  wrap?: 'hard' | 'soft' | 'off'
  /** Web change event. {@link TextareaProps.onValueChange} also works on native. */
  onChange?: EventHandler<KitFieldChangeEvent>
  onInput?: FormEventHandler
}

/**
 * Base props for select elements.
 */
export interface SelectElementProps extends HTMLElementProps {
  name?: string
  required?: boolean
  autoFocus?: boolean
  multiple?: boolean
  /** Web change event. {@link SelectProps.onValueChange} also works on native. */
  onChange?: EventHandler<KitFieldChangeEvent>
}

/**
 * Base props for form elements.
 */
export interface FormElementProps extends HTMLElementProps {
  action?: string
  method?: 'get' | 'post'
  encType?: string
  target?: string
  noValidate?: boolean
  autoComplete?: 'on' | 'off'
  onSubmit?: FormEventHandler
  onReset?: FormEventHandler
}

/**
 * Standard size scale used across all molecule UI components (buttons, inputs, badges, etc.).
 */
export type Size = 'xs' | 'sm' | 'md' | 'lg' | 'xl'

/**
 * Button size variants (extends Size with 'icon' for square icon-only buttons).
 */
export type ButtonSize = Size | 'icon'

/**
 * Semantic color variants used across components for status indication.
 */
export type ColorVariant = 'primary' | 'secondary' | 'success' | 'warning' | 'error' | 'info'

// ============================================================================
// BUTTON
// ============================================================================

/**
 * Button visual variant styles.
 */
export type ButtonVariant = 'solid' | 'outline' | 'ghost' | 'link'

/**
 * Props for the Button component.
 */
export interface ButtonProps extends ButtonElementProps {
  /**
   * Button content.
   */
  children?: Children

  /**
   * Visual variant.
   */
  variant?: ButtonVariant

  /**
   * Color scheme.
   */
  color?: ColorVariant

  /**
   * Button size.
   */
  size?: ButtonSize

  /**
   * Whether the button is in a loading state.
   */
  loading?: boolean

  /**
   * Loading text to display.
   */
  loadingText?: string

  /**
   * Whether the button takes full width.
   */
  fullWidth?: boolean

  /**
   * Icon to display before the label.
   */
  leftIcon?: Children

  /**
   * Icon to display after the label.
   */
  rightIcon?: Children
}

// ============================================================================
// INPUT
// ============================================================================

/**
 * Allowed HTML input type attribute values for the Input component.
 */
export type InputType =
  | 'text'
  | 'email'
  | 'password'
  | 'number'
  | 'tel'
  | 'url'
  | 'search'
  | 'date'
  | 'time'
  | 'datetime-local'

/**
 * Horizontal text alignment inside form controls (`Input`, `Select`, `Textarea`).
 */
export type FieldAlign = 'left' | 'center' | 'right'

/**
 * Where a form control (`Input`, `Select`, `Textarea`) renders its `label`.
 *
 * - `'inside'` (default): compact label anchored at the top-left inside the field
 *   (the Molecule v1 style). Any part of the field — including the label area —
 *   is clickable and focuses/opens the control.
 * - `'outside'`: block label rendered above the field.
 */
export type FieldLabelPosition = 'inside' | 'outside'

/**
 * Props for the Input component (text field, email, password, etc.).
 *
 * Field events and value callbacks: `onChange` receives `KitFieldChangeEvent`
 * (`event.target.value: string` and `event.currentTarget.value: string`), and
 * `onValueChange` receives `(value: string) => void` directly on web and native.
 * `leftElement` and `rightElement` use framework-neutral `Children` (`ReactNode`
 * in `@molecule/app-ui-react`). `label` renders inside at the top-left by default
 * (`labelPosition="inside"`) or above with `labelPosition="outside"`.
 *
 * Ref element: the native `<input>`.
 */
export interface InputProps extends InputElementProps, Pick<TextFieldProps, 'onValueChange'> {
  /** The edited field's text is available as `event.target.value`. */
  onChange?: EventHandler<KitFieldChangeEvent>

  /**
   * Input type.
   */
  type?: InputType

  /**
   * Input size.
   */
  size?: Size

  /**
   * Horizontal text alignment inside the input (see {@link InputClassOptions.align}).
   * @default 'left'
   */
  align?: FieldAlign

  /**
   * Label text. Rendered at the top-left inside the field by default; pass
   * `labelPosition="outside"` to place it above the field.
   */
  label?: string

  /**
   * Where the `label` is rendered (`'inside'` by default, `'outside'` for a block label above).
   * @default 'inside'
   */
  labelPosition?: FieldLabelPosition

  /**
   * Error message.
   */
  error?: string

  /**
   * Hint/help text.
   */
  hint?: string

  /**
   * Element to display on the left.
   */
  leftElement?: Children

  /**
   * Element to display on the right.
   */
  rightElement?: Children

  /**
   * Whether to show a clear button.
   */
  clearable?: boolean

  /**
   * Called when the clear button is clicked.
   */
  onClear?: () => void

  /**
   * Accessible label for the clear button.
   * @default 'Clear'
   */
  clearLabel?: string
}

// ============================================================================
// FLOATING INPUT
// ============================================================================

/**
 * Props for the FloatingInput component: an input whose placeholder is also its label, drawn
 * above the text.
 *
 * Ref element: the native `<input>`.
 */
export interface FloatingInputProps
  extends InputElementProps, Pick<TextFieldProps, 'onValueChange'> {
  /**
   * Input type.
   */
  type?: InputType

  /**
   * Horizontal text alignment inside the input.
   * @default 'center'
   */
  align?: FieldAlign
}

// ============================================================================
// TEXTAREA
// ============================================================================

/**
 * Props for the Textarea component.
 *
 * Ref element: the native `<textarea>`.
 */
export interface TextareaProps extends TextareaElementProps, Pick<TextFieldProps, 'onValueChange'> {
  /**
   * Text size tier (see {@link TextareaClassOptions.size}) — pass the same
   * `size` as a neighboring Input or Select for identical font sizes and line heights.
   */
  size?: Size

  /**
   * Horizontal text alignment inside the textarea.
   * @default 'left'
   */
  align?: FieldAlign

  /**
   * Label text. Rendered at the top-left inside the field by default; pass
   * `labelPosition="outside"` to place it above the field.
   */
  label?: string

  /**
   * Where the `label` is rendered (`'inside'` by default, `'outside'` for a block label above).
   * @default 'inside'
   */
  labelPosition?: FieldLabelPosition

  /**
   * Error message.
   */
  error?: string

  /**
   * Hint/help text.
   */
  hint?: string

  /**
   * Whether the textarea auto-resizes.
   */
  autoResize?: boolean

  /**
   * Minimum number of rows.
   */
  minRows?: number

  /**
   * Maximum number of rows.
   */
  maxRows?: number
}

// ============================================================================
// SELECT
// ============================================================================

/**
 * A single option in a Select dropdown.
 */
export interface SelectOption<T = string> {
  /**
   * Option value.
   */
  value: T

  /**
   * Display label.
   */
  label: string

  /**
   * Whether the option is disabled.
   */
  disabled?: boolean

  /**
   * Option group (for grouped selects).
   */
  group?: string
}

/**
 * Props for the Select dropdown component (single or multi-select).
 *
 * Ref element: the native `<select>`.
 */
export interface SelectProps<T = string> extends SelectElementProps {
  /**
   * Select options.
   */
  options: SelectOption<T>[]

  /**
   * Current value.
   */
  value?: T

  /**
   * Called with the selected value on web and native.
   */
  onValueChange?: (value: T) => void

  /**
   * Select size.
   */
  size?: Size

  /**
   * Horizontal text alignment inside the select.
   * @default 'left'
   */
  align?: FieldAlign

  /**
   * Label text. Rendered at the top-left inside the field by default; pass
   * `labelPosition="outside"` to place it above the field.
   */
  label?: string

  /**
   * Where the `label` is rendered (`'inside'` by default, `'outside'` for a block label above).
   * @default 'inside'
   */
  labelPosition?: FieldLabelPosition

  /**
   * Placeholder text.
   */
  placeholder?: string

  /**
   * Error message.
   */
  error?: string

  /**
   * Hint/help text.
   */
  hint?: string

  /**
   * Whether to allow clearing the selection.
   */
  clearable?: boolean
}

// ============================================================================
// CHECKBOX
// ============================================================================

/**
 * Props for the Checkbox component.
 *
 * Ref element: the native `<input type="checkbox">`.
 */
export interface CheckboxProps extends InputElementProps, Pick<CheckFieldProps, 'onCheckedChange'> {
  /**
   * Checkbox label.
   */
  label?: Children

  /**
   * Whether the checkbox is checked.
   */
  checked?: boolean

  /**
   * Whether the checkbox is in an indeterminate state.
   */
  indeterminate?: boolean

  /**
   * Checkbox size.
   */
  size?: Size

  /**
   * Error message.
   */
  error?: string
}

// ============================================================================
// RADIO
// ============================================================================

/**
 * A single option in a RadioGroup.
 */
export interface RadioOption<T = string> {
  /**
   * Option value.
   */
  value: T

  /**
   * Display label.
   */
  label: Children

  /**
   * Whether the option is disabled.
   */
  disabled?: boolean
}

/**
 * Props for the RadioGroup component.
 */
export interface RadioGroupProps<T = string> extends BaseProps {
  /**
   * Radio options.
   */
  options: RadioOption<T>[]

  /**
   * Current value.
   */
  value?: T

  /**
   * Change handler.
   */
  onChange?: (value: T) => void

  /**
   * Radio size.
   */
  size?: Size

  /**
   * Group label.
   */
  label?: string

  /**
   * Shared `name` attribute for the group's radio inputs (used for native
   * form submission). When omitted, a unique per-instance name is generated
   * so separate groups never merge — the visible `label` is deliberately
   * NOT used as the name, because two groups with the same label (e.g. two
   * "Size" pickers) would otherwise form ONE native radio group and
   * deselect each other.
   */
  name?: string

  /**
   * Layout direction.
   */
  direction?: 'horizontal' | 'vertical'

  /**
   * Error message.
   */
  error?: string
}

// ============================================================================
// SWITCH/TOGGLE
// ============================================================================

/**
 * Props for the Switch/Toggle component.
 *
 * Ref element: the `role="switch"` button.
 */
export interface SwitchProps extends InputElementProps, Pick<CheckFieldProps, 'onCheckedChange'> {
  /**
   * Switch label.
   */
  label?: Children

  /**
   * Whether the switch is on.
   */
  checked?: boolean

  /**
   * Switch size.
   */
  size?: Size

  /**
   * Color when on.
   */
  color?: ColorVariant
}

// ============================================================================
// MODAL
// ============================================================================

/**
 * Modal size variants including full-screen.
 */
export type ModalSize = 'sm' | 'md' | 'lg' | 'xl' | 'full'

/**
 * Props for the Modal/Dialog component.
 *
 * Ref element: the dialog (`role="dialog"`), empty while closed.
 */
export interface ModalProps extends HTMLElementProps {
  /**
   * Whether the modal is open.
   */
  open: boolean

  /**
   * Called when the modal should close.
   */
  onClose: () => void

  /**
   * Modal title.
   */
  title?: string

  /**
   * Modal content.
   */
  children?: Children

  /**
   * Modal size.
   */
  size?: ModalSize

  /**
   * Whether to show a close button.
   */
  showCloseButton?: boolean

  /**
   * Whether clicking the overlay closes the modal.
   */
  closeOnOverlayClick?: boolean

  /**
   * Whether pressing Escape closes the modal.
   */
  closeOnEscape?: boolean

  /**
   * Footer content (typically action buttons).
   */
  footer?: Children

  /**
   * Whether the modal is centered vertically.
   */
  centered?: boolean

  /**
   * Whether to prevent body scroll when open.
   */
  preventScroll?: boolean

  /**
   * Accessible label for the close button.
   * @default 'Close'
   */
  closeLabel?: string

  /**
   * The control that takes focus when the modal opens, such as the field a dialog exists to fill.
   * Without it, focus goes to the first focusable control, or to the dialog when it has none. The
   * modal reads it once the open dialog is in the document, so a control rendered in the
   * children can be named here.
   */
  initialFocus?: OverlayTarget
}

// ============================================================================
// SPINNER/LOADER
// ============================================================================

/**
 * Props for the Spinner/loading indicator component.
 */
export interface SpinnerProps extends BaseProps {
  /**
   * Spinner size.
   */
  size?: Size

  /**
   * Spinner color.
   */
  color?: ColorVariant | string

  /**
   * Loading label (for accessibility).
   */
  label?: string

  /**
   * Spinner thickness.
   */
  thickness?: number
}

// ============================================================================
// AVATAR
// ============================================================================

/**
 * Props for the Avatar component.
 */
export interface AvatarProps extends HTMLElementProps {
  /** Content displayed inside the avatar alongside its image or fallback. */
  children?: Children

  /**
   * Image source URL.
   */
  src?: string

  /**
   * Alt text for the image.
   */
  alt?: string

  /**
   * Name for fallback initials.
   */
  name?: string

  /**
   * Avatar size.
   */
  size?: Size | number

  /**
   * Whether the avatar is rounded.
   */
  rounded?: boolean

  /**
   * Fallback element when no image.
   */
  fallback?: Children
}

// ============================================================================
// BADGE
// ============================================================================

/**
 * Props for the Badge component (status labels, counts, tags).
 *
 * Accepts `children` (`ReactNode` in `@molecule/app-ui-react`), `color`
 * (`ColorVariant`), `variant` (`'solid' | 'outline' | 'subtle'`), `size` (`Size`),
 * `rounded`, and `HTMLElementProps`.
 */
export interface BadgeProps extends HTMLElementProps {
  /**
   * Badge content.
   */
  children?: Children

  /**
   * Badge color.
   */
  color?: ColorVariant

  /**
   * Badge variant.
   */
  variant?: 'solid' | 'outline' | 'subtle'

  /**
   * Badge size.
   */
  size?: Size

  /**
   * Whether the badge is rounded.
   */
  rounded?: boolean
}

// ============================================================================
// TOOLTIP
// ============================================================================

/**
 * Position where a tooltip renders relative to its trigger element (top, bottom, left, right, and corner variants).
 */
export type TooltipPlacement =
  'top' | 'bottom' | 'left' | 'right' | 'top-start' | 'top-end' | 'bottom-start' | 'bottom-end'

/**
 * Props for the Tooltip component (hover/focus popover with informational text).
 *
 * Ref element: the `role="tooltip"` box, empty while hidden.
 */
export interface TooltipProps extends HTMLElementProps {
  /**
   * Tooltip content.
   */
  content: Children

  /**
   * Element that triggers the tooltip.
   */
  children: Children

  /**
   * Tooltip placement.
   */
  placement?: TooltipPlacement

  /**
   * Delay before showing (ms).
   */
  delay?: number

  /**
   * Whether the tooltip has an arrow.
   */
  hasArrow?: boolean
}

// ============================================================================
// CARD
// ============================================================================

/**
 * Props for the Card container component (elevated, outlined, or filled surface).
 */
export interface CardProps extends HTMLElementProps {
  /**
   * Card content.
   */
  children?: Children

  /**
   * Card variant.
   */
  variant?: 'elevated' | 'outlined' | 'filled'

  /**
   * Whether the card is interactive (clickable).
   */
  interactive?: boolean

  /**
   * Padding size.
   */
  padding?: Size | 'none'
}

/** Props of a card's header, title, description, content and footer. */
export interface CardSectionProps extends ElementProps {
  /** Tooltip text. */
  title?: string

  /** CSS for the web. */
  style?: CSSProperties

  /** Contents. */
  children?: Children
}

// ============================================================================
// LAYOUT
// ============================================================================

/**
 * Props for the Container layout component.
 */
export interface ContainerProps extends HTMLElementProps {
  /**
   * Container content.
   */
  children?: Children

  /**
   * Maximum width.
   */
  maxWidth?: 'sm' | 'md' | 'lg' | 'xl' | '2xl' | 'full' | string

  /**
   * Whether to center the container.
   */
  centered?: boolean

  /**
   * Horizontal padding.
   */
  paddingX?: Size | string
}

/**
 * Flex container props.
 */
export interface FlexProps extends HTMLElementProps {
  /**
   * Flex content.
   */
  children?: Children

  /**
   * Flex direction.
   */
  direction?: 'row' | 'column' | 'row-reverse' | 'column-reverse'

  /**
   * Justify content.
   */
  justify?: 'start' | 'end' | 'center' | 'between' | 'around' | 'evenly'

  /**
   * Align items.
   */
  align?: 'start' | 'end' | 'center' | 'baseline' | 'stretch'

  /**
   * Flex wrap.
   */
  wrap?: 'wrap' | 'nowrap' | 'wrap-reverse'

  /**
   * Gap between items.
   */
  gap?: Size | string | number
}

/**
 * Grid container props.
 */
export interface GridProps extends HTMLElementProps {
  /**
   * Grid content.
   */
  children?: Children

  /**
   * Number of columns.
   */
  columns?: number | string

  /**
   * Number of rows.
   */
  rows?: number | string

  /**
   * Gap between items.
   */
  gap?: Size | string | number

  /**
   * Column gap.
   */
  columnGap?: Size | string | number

  /**
   * Row gap.
   */
  rowGap?: Size | string | number
}

/**
 * Props for the Spacer layout component (adds whitespace between elements).
 */
export interface SpacerProps extends BaseProps {
  /**
   * Space size.
   */
  size?: Size | string | number

  /**
   * Whether the spacer is horizontal.
   */
  horizontal?: boolean
}

// ============================================================================
// FORM
// ============================================================================

/**
 * Props for the Form component (wraps inputs with submission handling and validation).
 *
 * Submission shape: `onFormSubmit(data, meta)` receives `data: Record<string, unknown>`
 * collected via `new FormData(form, submitter)` (so a clicked `<Button type="submit"
 * name="..." value="...">` is included in `data`) and optional `meta?: FormSubmitMeta`
 * (`{ submitter?: { name?: string; value?: string } }`). Returning a Promise keeps
 * submission pending until settled. Native `onSubmit` / `onReset` remain available
 * from `FormElementProps`. `children` is `ReactNode` in `@molecule/app-ui-react`.
 */
export interface FormProps extends FormElementProps {
  /**
   * Form content.
   */
  children?: Children

  /**
   * Submit handler with collected form data (including any clicked named submit button
   * via `new FormData(form, submitter)`) and optional submission metadata (`meta?.submitter`).
   */
  onFormSubmit?: (data: Record<string, unknown>, meta?: FormSubmitMeta) => void | Promise<void>

  /**
   * Whether the form is submitting.
   */
  submitting?: boolean
}

/**
 * Form field wrapper props.
 */
export interface FormFieldProps extends HTMLElementProps {
  /**
   * Field content.
   */
  children?: Children

  /**
   * Field label.
   */
  label?: string

  /**
   * Field name.
   */
  name?: string

  /**
   * Error message.
   */
  error?: string

  /**
   * Hint/help text.
   */
  hint?: string

  /**
   * Whether the field is required.
   */
  required?: boolean
}

// ============================================================================
// ALERTS & NOTIFICATIONS
// ============================================================================

/**
 * Props for the Alert component.
 */
export interface AlertProps extends HTMLElementProps {
  /**
   * Alert content.
   */
  children?: Children

  /**
   * Alert title.
   */
  title?: string

  /**
   * Alert status/type.
   */
  status?: ColorVariant

  /**
   * Alert variant.
   */
  variant?: 'solid' | 'subtle' | 'outline' | 'left-accent'

  /**
   * Whether the alert is dismissible.
   */
  dismissible?: boolean

  /**
   * Called when dismissed.
   */
  onDismiss?: () => void

  /**
   * Icon to display.
   */
  icon?: Children

  /**
   * Accessible label for the dismiss button.
   * @default 'Dismiss'
   */
  dismissLabel?: string
}

/**
 * Props for the Toast/notification component.
 */
export interface ToastProps extends HTMLElementProps {
  /**
   * Toast content.
   */
  children?: Children

  /**
   * Toast title.
   */
  title?: string

  /**
   * Toast description.
   */
  description?: string

  /**
   * Toast status/type.
   */
  status?: ColorVariant

  /**
   * Duration in milliseconds (0 for persistent).
   */
  duration?: number

  /**
   * Whether the toast is dismissible.
   */
  dismissible?: boolean

  /**
   * Called when dismissed.
   */
  onDismiss?: () => void

  /**
   * Toast position.
   */
  position?: 'top' | 'top-right' | 'top-left' | 'bottom' | 'bottom-right' | 'bottom-left'

  /**
   * Accessible label for the close button.
   * @default 'Close'
   */
  closeLabel?: string
}

// ============================================================================
// TABS
// ============================================================================

/**
 * A single tab in a Tabs component.
 */
export interface TabItem<T = string> {
  /**
   * Tab value/id.
   */
  value: T

  /**
   * Tab label.
   */
  label: Children

  /**
   * Tab content.
   */
  content?: Children

  /**
   * Whether the tab is disabled.
   */
  disabled?: boolean

  /**
   * Icon to display.
   */
  icon?: Children
}

/**
 * Props for the Tabs component (switchable tabbed content panels).
 */
export interface TabsProps<T = string> extends BaseProps {
  /** Additional content displayed after the tab panels. */
  children?: Children

  /**
   * Tab items.
   */
  items: TabItem<T>[]

  /**
   * Current active tab.
   */
  value?: T

  /**
   * Default active tab.
   */
  defaultValue?: T

  /**
   * Change handler.
   */
  onChange?: (value: T) => void

  /**
   * Tab variant.
   */
  variant?: 'line' | 'enclosed' | 'soft-rounded' | 'solid-rounded'

  /**
   * Tab size.
   */
  size?: Size

  /**
   * Whether tabs are fitted (take full width).
   */
  fitted?: boolean
}

// ============================================================================
// ACCORDION
// ============================================================================

/**
 * A single item in an Accordion component.
 */
export interface AccordionItem<T = string> {
  /**
   * Item value/id.
   */
  value: T

  /**
   * Item header/trigger.
   */
  header: Children

  /**
   * Item content.
   */
  content: Children

  /**
   * Whether the item is disabled.
   */
  disabled?: boolean
}

/**
 * Props for the Accordion component.
 */
export interface AccordionProps<T = string> extends BaseProps {
  /** Additional content displayed after the accordion items. */
  children?: Children

  /**
   * Accordion items.
   */
  items?: AccordionItem<T>[]

  /**
   * Expanded item(s).
   */
  value?: T | T[]

  /**
   * Default expanded item(s).
   */
  defaultValue?: T | T[]

  /**
   * Change handler.
   */
  onChange?: (value: T | T[]) => void

  /**
   * Whether multiple items can be expanded.
   */
  multiple?: boolean

  /**
   * Whether items can be collapsed.
   */
  collapsible?: boolean
}

// ============================================================================
// TABLE
// ============================================================================

/**
 * Table column definition.
 */
export interface TableColumn<T> {
  /**
   * Column key (data property).
   */
  key: keyof T | string

  /**
   * Column header.
   */
  header: Children

  /**
   * Custom cell renderer.
   */
  render?: (value: unknown, row: T, index: number) => Children

  /**
   * Column width.
   */
  width?: string | number

  /**
   * Whether the column is sortable.
   */
  sortable?: boolean

  /**
   * Text alignment.
   */
  align?: 'left' | 'center' | 'right'
}

/**
 * Props for the Table component.
 *
 * Ref element: the `<table>`.
 */
export interface TableProps<T> extends HTMLElementProps {
  /** Additional content displayed below the table inside its container. */
  children?: Children

  /**
   * Table data.
   */
  data: T[]

  /**
   * Column definitions.
   */
  columns: TableColumn<T>[]

  /**
   * Row key extractor.
   */
  rowKey?: keyof T | ((row: T) => string | number)

  /**
   * Whether to show borders.
   */
  bordered?: boolean

  /**
   * Whether rows are striped.
   */
  striped?: boolean

  /**
   * Whether rows are hoverable.
   */
  hoverable?: boolean

  /**
   * Table size.
   */
  size?: Size

  /**
   * Empty state content.
   */
  emptyContent?: Children

  /**
   * Loading state.
   */
  loading?: boolean

  /**
   * Sort configuration.
   */
  sort?: { key: string; direction: 'asc' | 'desc' }

  /**
   * Sort change handler.
   */
  onSort?: (key: string, direction: 'asc' | 'desc') => void

  /**
   * Row click handler.
   */
  onRowClick?: (row: T, index: number) => void
}

// ============================================================================
// PAGINATION
// ============================================================================

/**
 * Props for the Pagination component (page navigation with current page, total, page size, and change callbacks).
 */
export interface PaginationProps extends BaseProps {
  /**
   * Current page (1-indexed).
   */
  page: number

  /**
   * Total number of pages.
   */
  totalPages: number

  /**
   * Page change handler.
   */
  onChange: (page: number) => void

  /**
   * Number of sibling pages to show.
   */
  siblings?: number

  /**
   * Number of boundary pages to show.
   */
  boundaries?: number

  /**
   * Pagination size.
   */
  size?: Size

  /**
   * Whether to show first/last buttons.
   */
  showFirstLast?: boolean

  /**
   * Whether to show previous/next buttons.
   */
  showPrevNext?: boolean

  /**
   * Accessible labels for pagination controls.
   */
  labels?: {
    nav?: string
    first?: string
    previous?: string
    next?: string
    last?: string
    goToPage?: (page: number) => string
  }
}

// ============================================================================
// SKELETON
// ============================================================================

/**
 * Props for the Skeleton loading placeholder component.
 */
export interface SkeletonProps extends BaseProps {
  /**
   * Skeleton width.
   */
  width?: string | number

  /**
   * Skeleton height.
   */
  height?: string | number

  /**
   * Whether the skeleton is circular.
   */
  circle?: boolean

  /**
   * Border radius.
   */
  borderRadius?: string | number

  /**
   * Animation type.
   */
  animation?: 'pulse' | 'wave' | 'none'
}

// ============================================================================
// SEPARATOR
// ============================================================================

/**
 * Props for the Separator/Divider component.
 */
export interface SeparatorProps extends BaseProps {
  /**
   * Separator orientation.
   */
  orientation?: 'horizontal' | 'vertical'

  /**
   * Whether the separator is decorative only.
   */
  decorative?: boolean
}

// ============================================================================
// DROPDOWN
// ============================================================================

/**
 * Dropdown menu item.
 */
export interface DropdownItem<T = string> {
  /**
   * Item value/id.
   */
  value: T

  /**
   * Display label.
   */
  label: Children

  /**
   * Whether the item is disabled.
   */
  disabled?: boolean

  /**
   * Icon to display.
   */
  icon?: Children

  /**
   * Keyboard shortcut display.
   */
  shortcut?: string

  /**
   * Whether this is a separator.
   */
  separator?: boolean

  /**
   * Nested items (for submenus).
   */
  items?: DropdownItem<T>[]
}

/**
 * Props for the Dropdown menu component.
 *
 * Ref element: the `role="menu"` element, empty while closed (`testId` and `automationId` go to the trigger).
 */
export interface DropdownProps<T = string> extends BaseProps {
  /** Custom menu content displayed after any items while the menu is open. */
  children?: Children

  /**
   * Dropdown trigger element.
   */
  trigger: Children

  /**
   * Dropdown items.
   */
  items?: DropdownItem<T>[]

  /**
   * Called when an item is selected.
   */
  onSelect?: (value: T) => void

  /**
   * Dropdown placement.
   */
  placement?:
    'top' | 'top-start' | 'top-end' | 'bottom' | 'bottom-start' | 'bottom-end' | 'left' | 'right'

  /**
   * Whether the dropdown is open (controlled).
   */
  open?: boolean

  /**
   * Called when open state changes.
   */
  onOpenChange?: (open: boolean) => void

  /**
   * Menu alignment.
   */
  align?: 'start' | 'center' | 'end'

  /**
   * Menu width.
   */
  width?: 'trigger' | 'auto' | number | string

  /**
   * Gap in pixels between the trigger and the menu. Defaults to `4`.
   */
  offset?: number
}

// ============================================================================
// PAGE SHELL
// ============================================================================

/** Props for the PageShell component — authenticated page wrapper with navigation. */
export interface PageShellProps extends BaseProps {
  /** Sidebar content (navigation links). */
  sidebar?: Children
  /** Top bar content (breadcrumbs, user menu). */
  topbar?: Children
  /** Whether the sidebar is collapsed. */
  sidebarCollapsed?: boolean
  /** Callback when sidebar toggle is clicked. */
  onSidebarToggle?: () => void
  /** Main content. */
  children?: Children
}

// ============================================================================
// EMPTY STATE
// ============================================================================

/** Props for the EmptyState component — shown when a list or section has no data. */
export interface EmptyStateProps extends BaseProps {
  /** Custom content displayed inside the empty state. */
  children?: Children
  /** Icon or illustration to display. */
  icon?: Children
  /** Main heading text. */
  title?: string
  /** Description text. */
  description?: string
  /** Primary action button (e.g., "Create first item"). */
  action?: Children
}

// ============================================================================
// PAGE HEADER
// ============================================================================

/**
 * Props for the PageHeader component (consistent page title area).
 *
 * Accepts `title?: string`, `description?: string`, `actions?: Children` (`ReactNode`
 * in `@molecule/app-ui-react`), `breadcrumbs?: Array<{ label: string; href?: string }>`,
 * `children?: Children` (`ReactNode` in React), and `BaseProps`.
 */
export interface PageHeaderProps extends BaseProps {
  /** Custom content displayed inside the header. */
  children?: Children
  /** Page title. */
  title?: string
  /** Page description. */
  description?: string
  /** Action buttons (e.g., "Create", "Export"). */
  actions?: Children
  /** Breadcrumb trail. */
  breadcrumbs?: Array<{ label: string; href?: string }>
}

// ============================================================================
// CLASS MAP — STYLING-AGNOSTIC CLASS RESOLUTION
// ============================================================================

/**
 * Class value types accepted by the UIClassMap `cn()` function.
 * Supports strings, booleans, arrays, and conditional objects.
 */
export type ClassMapValue =
  | string
  | number
  | boolean
  | undefined
  | null
  | ClassMapValue[]
  | Record<string, boolean | undefined | null>

// ============================================================================
// UTILITY SCALES — Spacing, Typography, Sizing
// ============================================================================

/**
 * Abstract spacing scale. Each styling library maps these to its own units.
 * For Tailwind: 0 → 0, 1 → 0.25rem, 4 → 1rem, 8 → 2rem, etc.
 *
 * A step is the theme's base spacing unit (4 px on the web). The steps are the
 * ones every styling bond provides: a value a bond did not list would resolve to
 * nothing, so pass a step from this scale, never a number outside it.
 */
export type SpacingScale =
  | 0
  | 0.5
  | 1
  | 1.5
  | 2
  | 2.5
  | 3
  | 3.5
  | 4
  | 4.5
  | 5
  | 5.5
  | 6
  | 6.5
  | 7
  | 7.5
  | 8
  | 8.5
  | 9
  | 9.5
  | 10
  | 10.5
  | 11
  | 11.5
  | 12
  | 14
  | 16
  | 20
  | 24
  | 28
  | 32
  | 36
  | 40
  | 44
  | 48
  | 52
  | 56
  | 60
  | 64
  | 72
  | 80
  | 96

/**
 * Tailwind arbitrary value in bracket notation (e.g. `[440px]`, `[65%]`).
 */
export type TailwindArbitraryBracket = `[${string}]`

/**
 * CSS spacing property shorthand (padding/margin with direction). `ml`/`mr` are the sides as the
 * page is read left to right, `ms`/`me` as the text's direction reads them.
 */
export type SpacingProperty =
  | 'p'
  | 'px'
  | 'py'
  | 'pt'
  | 'pb'
  | 'pl'
  | 'pr'
  | 'm'
  | 'mx'
  | 'my'
  | 'mt'
  | 'mb'
  | 'ml'
  | 'mr'
  | 'ms'
  | 'me'

/**
 * Compound spacing specification for conflict-free overrides.
 *
 * Pass to `sp()` to get a style object (for use on the `style` prop).
 * More specific properties override less specific ones:
 * `pr` overrides `px` overrides `p` (same cascade as CSS shorthand).
 *
 * Returns `Record<string, string>` so it is compatible with any framework's
 * inline style API without requiring a React-specific import.
 *
 * @example
 * ```tsx
 * <div style={cm.sp({ p: 3, pr: 2 })} />
 * // → { paddingTop: '0.75rem', paddingBottom: '0.75rem',
 * //     paddingLeft: '0.75rem', paddingRight: '0.5rem' }
 * ```
 */
export type SpacingOverrides = Partial<Record<SpacingProperty, SpacingScale>>

/**
 * Viewport breakpoints for responsive visibility (`hiddenBelow`/`hiddenFrom`):
 * `sm` ≈ 640px, `md` ≈ 768px, `lg` ≈ 1024px, `xl` ≈ 1280px (each ClassMap
 * bond maps them to its own breakpoints).
 */
export type ResponsiveBreakpoint = 'sm' | 'md' | 'lg' | 'xl'

/**
 * Text size scale from extra-small to 9xl. A size outside it is a length:
 * `textSize({ px: 13 })`.
 */
export type TextScale =
  'xs' | 'sm' | 'base' | 'lg' | 'xl' | '2xl' | '3xl' | '4xl' | '5xl' | '6xl' | '7xl' | '8xl' | '9xl'

/**
 * Font weight scale.
 */
export type FontWeightScale =
  | 'thin'
  | 'extralight'
  | 'light'
  | 'normal'
  | 'medium'
  | 'semibold'
  | 'bold'
  | 'extrabold'
  | 'black'

/**
 * Max-width scale for constraining content.
 */
export type MaxWidthScale =
  | 'none'
  | 'xs'
  | 'sm'
  | 'md'
  | 'lg'
  | 'xl'
  | '2xl'
  | '3xl'
  | '4xl'
  | '5xl'
  | '6xl'
  | '7xl'
  | 'prose'
  | 'screen-sm'
  | 'screen-md'
  | 'screen-lg'
  | 'screen-xl'
  | 'full'
  | 'screen-2xl'
  | TailwindArbitraryBracket

/**
 * Width value — fractional, keyword, or numeric (mapped to spacing scale).
 */
export type WidthValue =
  | 'full'
  | '1/2'
  | '1/3'
  | '2/3'
  | '1/4'
  | '3/4'
  | 'auto'
  | 'screen'
  | 'fit'
  | 'min'
  | 'max'
  | 'px'
  | TailwindArbitraryBracket

/**
 * Height value — fractional, keyword, or numeric (mapped to spacing scale).
 */
export type HeightValue =
  | 'full'
  | 'screen'
  | 'auto'
  | '1/2'
  | '1/3'
  | '2/3'
  | '1/4'
  | '3/4'
  | 'px'
  | 'fit'
  | TailwindArbitraryBracket

/**
 * Options for resolving button CSS classes via UIClassMap.
 */
export interface ButtonClassOptions {
  /**
   * Visual treatment: `'solid'` (filled primary action, default), `'outline'` (bordered),
   * `'ghost'` (transparent until hover), or `'link'` (inline link styling).
   */
  variant?: ButtonVariant
  /**
   * Semantic color token: `'primary'` (default), `'secondary'`, `'info'`, `'success'`,
   * `'warning'`, or `'error'`.
   */
  color?: ColorVariant
  /** Button height and padding scale (`'xs'`, `'sm'`, `'md'` default, `'lg'`, `'xl'`, or `'icon'`). */
  size?: ButtonSize
  /** When `true`, expands the button to `width: 100%`. Defaults to `false`. */
  fullWidth?: boolean
}

/**
 * Options for resolving input CSS classes via UIClassMap.
 */
export interface InputClassOptions {
  error?: boolean
  size?: Size
  /**
   * Horizontal text alignment inside the input. Defaults to `'left'` so plain
   * inputs align consistently with selects, date inputs, and textareas.
   */
  align?: FieldAlign
  /**
   * Whether the field renders an inside top-left label (`labelPosition="inside"`),
   * reserving top padding inside the box so the value sits cleanly beneath it.
   */
  hasLabel?: boolean
}

/**
 * Options for textarea class resolution.
 */
export interface TextareaClassOptions {
  error?: boolean
  /**
   * Text size tier, matching {@link InputClassOptions.size} and {@link SelectClassOptions.size}
   * so neighboring inputs, selects, and textareas render identical font sizes and line heights.
   */
  size?: Size
  /**
   * Horizontal text alignment inside the textarea. Defaults to `'left'`.
   */
  align?: FieldAlign
  /**
   * Whether the field renders an inside top-left label (`labelPosition="inside"`),
   * reserving top padding inside the box.
   */
  hasLabel?: boolean
}

/**
 * Options for resolving select CSS classes via UIClassMap.
 */
export interface SelectClassOptions {
  error?: boolean
  size?: Size
  /**
   * Horizontal text alignment inside the select. Defaults to `'left'`.
   */
  align?: FieldAlign
  /**
   * Whether the field renders an inside top-left label (`labelPosition="inside"`),
   * reserving top padding inside the box.
   */
  hasLabel?: boolean
  /**
   * Whether the select renders as a multi-option listbox (`multiple` attribute).
   */
  multiple?: boolean
}

/**
 * Options for resolving inside field label classes via UIClassMap.
 */
export interface FieldLabelInsideClassOptions {
  size?: Size
  required?: boolean
  error?: boolean
}

/**
 * Options for resolving checkbox CSS classes via UIClassMap.
 */
export interface CheckboxClassOptions {
  error?: boolean
}

/**
 * Options for resolving radio CSS classes via UIClassMap.
 */
export interface RadioClassOptions {
  error?: boolean
}

/**
 * Options for switch class resolution.
 */
export interface SwitchClassOptions {
  size?: Size
  /**
   * Color used for the checked/on track. Reuses the same semantic color
   * scale as `ButtonClassOptions.color`/`BadgeClassOptions.variant`.
   * @default 'primary'
   */
  color?: ColorVariant
}

/**
 * Options for label class resolution.
 */
export interface LabelClassOptions {
  required?: boolean
}

/**
 * Options for resolving card CSS classes via UIClassMap.
 */
export interface CardClassOptions {
  /**
   * Surface emphasis: `'default'` (standard surface + border), `'elevated'` (shadowed),
   * `'outline'` (border without fill), or `'ghost'` (no border or shadow).
   */
  variant?: 'default' | 'elevated' | 'outline' | 'ghost'
}

/**
 * Options for resolving badge CSS classes via UIClassMap.
 */
export interface BadgeClassOptions {
  /** Semantic color token (`'primary'`, `'secondary'`, `'info'`, `'success'`, `'warning'`, or `'error'`). */
  variant?: ColorVariant
  /** Text and padding scale (`'xs'`, `'sm'`, `'md'`, `'lg'`, `'xl'`). */
  size?: Size
}

/**
 * Options for resolving alert CSS classes via UIClassMap.
 */
export interface AlertClassOptions {
  /** Semantic tone controlling background, border, and icon color (`'default'` when omitted). */
  variant?: 'default' | 'info' | 'success' | 'warning' | 'error'
}

/**
 * Options for resolving avatar CSS classes via UIClassMap.
 */
export interface AvatarClassOptions {
  size?: Size
}

/**
 * Options for resolving modal/dialog CSS classes via UIClassMap.
 */
export interface ModalClassOptions {
  size?: ModalSize
}

/**
 * Options for resolving spinner CSS classes via UIClassMap.
 */
export interface SpinnerClassOptions {
  size?: Size
}

/**
 * Options for toast class resolution.
 */
export interface ToastClassOptions {
  /** Semantic toast tone (`'default'` when omitted). */
  variant?: 'default' | 'success' | 'warning' | 'error' | 'info'
}

/**
 * Options for resolving separator CSS classes via UIClassMap.
 */
export interface SeparatorClassOptions {
  /** Divider axis: `'horizontal'` (default, full-width rule) or `'vertical'` (full-height rule). */
  orientation?: 'horizontal' | 'vertical'
}

/**
 * Options for resolving accordion CSS classes via UIClassMap.
 */
export interface AccordionClassOptions {
  variant?: string
}

/**
 * Options for resolving tabs (`tabsList`/`tabsTrigger`/`tabsContent`) CSS
 * classes via UIClassMap. Active vs inactive trigger styling is NOT one of
 * these options — it is expressed as `data-[state=active]` CSS attribute
 * selectors baked into the returned class string, driven by the
 * `data-state="active"|"inactive"` attribute the framework binding already
 * sets on the trigger element (see `@molecule/app-ui-react`'s `Tabs`).
 */
export interface TabsClassOptions {
  /**
   * Visual style: underline indicator, bordered/filled boxes, a soft-bg
   * pill, or a solid-bg pill.
   */
  variant?: 'line' | 'enclosed' | 'soft-rounded' | 'solid-rounded'
  size?: Size
}

/**
 * Options for pagination item class resolution.
 */
export interface PaginationClassOptions {
  active?: boolean
  size?: Size
}

/**
 * Options for container class resolution.
 */
export interface ContainerClassOptions {
  /** Max-width breakpoint tier (`'sm'`, `'md'`, `'lg'`, `'xl'`, `'2xl'`, or `'full'`). `cm.container()` defaults to `'xl'` (the `Container` component defaults to `'lg'`). */
  size?: Size | '2xl' | 'full'
}

/**
 * Options for flex class resolution.
 */
export interface FlexClassOptions {
  /** Main-axis flow: `'row'` (default), `'col'`, `'row-reverse'`, or `'col-reverse'`. */
  direction?: 'row' | 'col' | 'row-reverse' | 'col-reverse'
  /** Cross-axis item alignment (`align-items`): `'start'`, `'center'`, `'end'`, `'stretch'`, or `'baseline'`. */
  align?: 'start' | 'center' | 'end' | 'stretch' | 'baseline'
  /** Main-axis distribution (`justify-content`): `'start'`, `'center'`, `'end'`, `'between'`, `'around'`, or `'evenly'`. */
  justify?: 'start' | 'center' | 'end' | 'between' | 'around' | 'evenly'
  /**
   * Flex line-wrapping mode (`flex-wrap`): pass the string literal `'wrap'`,
   * `'nowrap'`, or `'wrap-reverse'` (never boolean `true` or `false`).
   * Omitting `wrap` leaves CSS `flex-wrap` at its default (`nowrap`).
   */
  wrap?: 'wrap' | 'nowrap' | 'wrap-reverse'
  /** Named spacing token (`'none'`, `'xs'`, `'sm'`, `'md'`, `'lg'`, `'xl'`) or spacing scale index (e.g. `3`). */
  gap?: 'none' | 'xs' | 'sm' | 'md' | 'lg' | 'xl' | number
}

/**
 * Options for grid class resolution.
 */
export interface GridClassOptions {
  /** Column count (1 to 12). */
  cols?: number
  /** Named spacing token (`'none'`, `'xs'`, `'sm'`, `'md'`, `'lg'`, `'xl'`) or spacing scale index (e.g. `10`). */
  gap?: 'none' | 'xs' | 'sm' | 'md' | 'lg' | 'xl' | number
  /**
   * Mobile-first responsive collapse. When omitted (the default), a grid of
   * `cols >= 2` starts at a single column on small screens and steps up to
   * `cols` at larger breakpoints, so cards don't overflow on mobile. Pass
   * `false` for a FIXED `cols`-column grid at every viewport width. Ignored
   * for `cols <= 1` (always single-column) and by ClassMap bonds without a
   * breakpoint system (e.g. NativeWind).
   */
  responsive?: boolean
}

/**
 * Toast position values for screen placement.
 */
export type ToastPosition =
  'top' | 'top-right' | 'top-left' | 'bottom' | 'bottom-right' | 'bottom-left'

/** Tones of an accent bar: the semantic colors, the brand primary, or `custom` (the `--mol-accent` variable). */
export type AccentTone = 'default' | 'primary' | 'info' | 'success' | 'warning' | 'error' | 'custom'

/**
 * UIClassMap interface — the contract for styling-agnostic class resolution.
 *
 * Each styling library (Tailwind, Bootstrap, etc.) provides its own UIClassMap
 * implementation. Component resolvers accept GENERIC variant names from
 * `@molecule/app-ui` types and map to library-specific classes internally.
 *
 * Framework UI packages (`@molecule/app-ui-react`, etc.) call getClassMap()
 * at render time to resolve classes without knowing which styling library
 * is active.
 *
 * @example
 * ```typescript
 * // At app startup:
 * import { setClassMap } from '`@molecule/app-ui`'
 * import { classMap } from '`@molecule/app-ui-tailwind`'
 * setClassMap(classMap)
 *
 * // In framework components:
 * const cm = getClassMap()
 * const classes = cm.cn(cm.button({ variant: 'solid', size: 'md' }), className)
 * ```
 *
 * The style primitives (spacing, size, colour, type, surfaces, motion and the
 * conditions they apply under) are declared in {@link UIClassMapPrimitives}, which
 * this interface includes and which `cm.when(…)` returns.
 */
export interface UIClassMap extends UIClassMapNativeSplit, UIClassMapPrimitives {
  /**
   * Merges class names with library-specific conflict resolution
   * (e.g. tailwind-merge for Tailwind).
   */
  cn(...classes: ClassMapValue[]): string

  // ---- Component resolvers (functions) ----

  button(opts?: ButtonClassOptions): string
  input(opts?: InputClassOptions): string
  textarea(opts?: TextareaClassOptions): string
  select(opts?: SelectClassOptions): string
  checkbox(opts?: CheckboxClassOptions): string
  radio(opts?: RadioClassOptions): string
  /** The shared checkbox or radio mark path and its text color classes, for device rendering. */
  checkFieldMark?: (
    mark: 'checked' | 'mixed' | 'radio',
    controlClasses?: string,
  ) => { path: string; className: string }
  switchBase(opts?: SwitchClassOptions): string
  switchTrack(opts?: SwitchClassOptions): string
  switchThumb(opts?: SwitchClassOptions): string
  label(opts?: LabelClassOptions): string
  /** Inside label anchored at top-left inside an Input, Select, or Textarea. */
  fieldLabelInside(opts?: FieldLabelInsideClassOptions): string
  card(opts?: CardClassOptions): string
  badge(opts?: BadgeClassOptions): string
  alert(opts?: AlertClassOptions): string
  avatar(opts?: AvatarClassOptions): string
  modal(opts?: ModalClassOptions): string
  spinner(opts?: SpinnerClassOptions): string
  toast(opts?: ToastClassOptions): string
  separator(opts?: SeparatorClassOptions): string
  accordion(opts?: AccordionClassOptions): string
  pagination(opts?: PaginationClassOptions): string
  tabsList(opts?: TabsClassOptions): string
  tabsTrigger(opts?: TabsClassOptions): string
  tabsContent(opts?: TabsClassOptions): string
  tooltip(): string
  progress(): string
  progressBar(): string
  skeleton(): string
  container(opts?: ContainerClassOptions): string
  flex(opts?: FlexClassOptions): string
  grid(opts?: GridClassOptions): string

  // ---- Variant resolvers (parameterized sub-component classes) ----

  /**
   * Returns card padding class for the given size ('none' removes padding).
   */
  cardPadding(size?: Size | 'none'): string
  /**
   * Returns progress bar height class for the given size.
   */
  progressHeight(size?: Size): string
  /**
   * Returns progress bar fill color class for the given color variant.
   */
  progressColor(color?: ColorVariant): string
  /**
   * Returns toast container positioning class for the given position.
   */
  toastContainer(opts?: { position?: ToastPosition }): string
  /**
   * Returns radio group layout class for horizontal or vertical direction.
   */
  radioGroupLayout(direction?: 'horizontal' | 'vertical'): string
  /**
   * Returns spacer element class (block or inline with configurable size).
   */
  spacer(opts?: { size?: Size; horizontal?: boolean }): string

  // ---- Static class strings (sub-components without variants) ----

  formError: string
  formHint: string
  cardHeader: string
  cardTitle: string
  cardDescription: string
  cardContent: string
  cardFooter: string
  /**
   * Left-accent strip classes for Alert variant="left-accent", keyed by the
   * alert's status (Alert calls `cm.alertLeftAccent({ variant })`). Renders
   * the same inset bar as {@link UIClassMap.accentCard}.
   */
  alertLeftAccent(opts?: { variant?: 'default' | 'info' | 'success' | 'warning' | 'error' }): string
  /**
   * A block with a colored bar down its leading edge: the bar sits INSIDE the
   * block (inset from the edge, clear of rounded corners, rounded ends) rather
   * than as a hard border-left. The block's own padding, background and border
   * come from the caller (a card, a list row, a note). `tone: 'custom'` reads
   * the color from the `--mol-accent` CSS variable the caller sets inline, for
   * data-driven colors (a chart series, a provider). Pair the heading with
   * {@link UIClassMap.accentCardLabel} in the same tone so it matches the bar.
   */
  accentCard(opts?: { tone?: AccentTone }): string
  /**
   * The small uppercase heading of an {@link UIClassMap.accentCard} block, in
   * the bar's color. Same tones as the card.
   */
  accentCardLabel(opts?: { tone?: AccentTone }): string
  alertTitle: string
  alertDescription: string
  avatarImage: string
  avatarFallback: string
  dialogOverlay: string
  dialogHeader: string
  dialogFooter: string
  dialogTitle: string
  dialogDescription: string
  dialogClose: string
  /**
   * Floating close button for title-less dialogs: overlays the top-right
   * corner of the dialog box instead of occupying a full-width header row
   * that pushes the body down.
   */
  dialogCloseFloating: string
  /** Modal centering wrapper: fixed full-screen flex container for centering content. */
  dialogWrapper: string
  /** Modal scrollable body area with padding. */
  dialogBody: string
  /** Bottom-anchored sheet panel for pickers and action menus (mobile pattern). */
  actionSheet: string
  /** Header section of an action sheet with bottom border. */
  actionSheetHeader: string
  dropdownContent: string
  dropdownItem: string
  dropdownSeparator: string
  dropdownLabel: string
  table: string
  tableHeader: string
  tableBody: string
  tableFooter: string
  tableRow: string
  tableHead: string
  tableCell: string
  /** Removes the trailing padding when the author adds a checkbox cell. */
  tableCellWithCheckbox?: string
  tableCaption: string
  tooltipContent: string
  toastViewport: string
  toastTitle: string
  toastDescription: string
  toastClose: string
  toastAction: string
  accordionRoot: string
  accordionItem: string
  accordionContent: string
  accordionContentInner: string
  paginationRoot: string
  paginationContent: string
  paginationLink: string
  paginationPrevious: string
  paginationNext: string
  paginationEllipsis: string
  center: string
  srOnly: string
  notSrOnly: string

  // ---- Icon size tokens ----

  /** Extra-small icon (e.g. 12×12). */
  iconXs: string
  /** Small icon (e.g. 16×16). Used for close buttons, sort indicators. */
  iconSm: string
  /** Medium icon (e.g. 20×20). Used for status icons, alerts, toasts. */
  iconMd: string

  // ---- Button sub-element tokens ----

  /** Left icon spacing inside buttons. */
  buttonIconLeft: string
  /** Right icon spacing inside buttons. */
  buttonIconRight: string
  /** Inline spinner inside loading buttons. */
  buttonSpinner: string

  // ---- Card sub-element tokens ----

  /** Interactive card hover/cursor behavior. */
  cardInteractive: string

  // ---- Alert sub-element tokens ----

  /** Alert icon wrapper (prevents shrinking). */
  alertIconWrapper: string
  /** Alert content area (fills remaining space). */
  alertContent: string
  /** Alert dismiss button styling. */
  alertDismiss: string

  // ---- Theme toggle tokens ----

  /** Theme toggle button (icon-only, transparent). */
  themeToggleButton: string

  // ---- OAuth tokens ----

  /** OAuth section "or continue with" divider container. */
  oauthDivider: string
  /** OAuth divider horizontal line. */
  oauthDividerLine: string
  /** OAuth divider text span (with background to mask line). */
  oauthDividerText: string
  /** OAuth button group (flex wrap container). */
  oauthButtonGroup: string
  /** Individual OAuth provider button. */
  oauthButton: string
  /** OAuth button icon wrapper (opacity transition). */
  oauthButtonIcon: string

  // ---- Auth page tokens ----

  /** Auth form error message. */
  authFormError: string
  /** Forgot password link button. */
  forgotPasswordLink: string

  // ---- Floating input sub-element tokens ----

  /** Floating input wrapper (relative inline-block). */
  floatingInputWrapper: string
  /** Floating input field class (sibling-selector hook for floating label). */
  floatingInput: string
  /** Floating input label/placeholder (absolute positioned). */
  floatingLabel: string

  // ---- Input sub-element tokens ----

  /** Input outer wrapper (full-width block). */
  inputWrapper: string
  /** Input inner wrapper (relative positioning for icons). */
  inputInner: string
  /** Left icon/element container inside input. */
  inputLeftElement: string
  /** Right icon/element container inside input. */
  inputRightElement: string
  /** Clear button inside input. */
  inputClearButton: string
  /** Input left padding when left element is present. */
  inputPadLeft: string
  /** Input right padding when right element is present. */
  inputPadRight: string
  /** Vertical offset applied to input/select adornments when an inside label is rendered. */
  inputAdornmentLabeled: string

  // ---- Select sub-element tokens ----

  /** Native select arrow area. */
  selectNative: string

  // ---- Label/Form sub-element tokens ----

  /** Block label with bottom margin (for use above inputs). */
  labelBlock: string
  /** Form fieldset wrapper. */
  formFieldset: string
  /** Fieldset with display:contents — invisible wrapper for disabled state. */
  formFieldsetContents: string
  /** Form field group wrapper. */
  formField: string
  /** Flex column wrapper around control + error message. */
  formFieldWrapper: string

  // ---- Control (Checkbox/Switch/Radio) shared tokens ----

  /** Control wrapper label (flex + gap + cursor). */
  controlLabel: string
  /** Inner control container (for checkbox/radio indicator). */
  controlContainer: string
  /** Control label text styling (font size, color, etc.). */
  controlText: string
  /** Disabled state for control wrappers. */
  controlDisabled: string

  // ---- Radio group tokens ----

  /** Radio group label/legend. */
  radioGroupLabel: string

  // ---- Accordion sub-element tokens ----

  /** Accordion trigger chevron icon (animated rotation). */
  accordionChevron: string
  /** Accordion trigger base (full-width, left-aligned). */
  accordionTriggerBase: string

  // ---- Tabs sub-element tokens ----

  /** Tabs list fitted variant (full-width). */
  tabsFitted: string
  /** Tab trigger fitted variant (flex-1). */
  tabTriggerFitted: string
  /** Tab trigger icon spacing. */
  tabTriggerIcon: string

  // ---- Pagination tokens ----

  /** Pagination button interactive classes (cursor). */
  paginationInteractive: string

  // ---- Progress sub-element tokens ----

  /** Progress outer wrapper (full-width). */
  progressWrapper: string
  /** Progress label container (flex between). */
  progressLabelContainer: string
  /** Progress label text styling. */
  progressLabelText: string
  /** Progress indeterminate animation. */
  progressIndeterminate: string
  /** Three-dot motion in web keyframes and native timing. Omission uses the standard typing pulse. */
  typingPulse?: DotPulseMotion

  // ---- Table sub-element tokens ----

  /** Table scrollable wrapper. */
  tableWrapper: string
  /** Table loading overlay. */
  tableLoadingOverlay: string
  /** Table empty state cell. */
  tableEmptyCell: string
  /** Table sort indicator wrapper. */
  tableSortWrapper: string
  /** Table sort icon spacing. */
  tableSortIcon: string
  /** Table striped row. */
  tableRowStriped: string
  /** Table hoverable row. */
  tableRowHoverable: string
  /** Table clickable row. */
  tableRowClickable: string
  /** Table sortable header. */
  tableHeadSortable: string
  /** Table bordered variant. */
  tableBordered: string

  // ---- Toast sub-element tokens ----

  /** Toast icon wrapper (prevents shrinking). */
  toastIconWrapper: string
  /** Toast content wrapper (fills remaining space). */
  toastContentWrapper: string

  // ---- Dropdown sub-element tokens ----

  /** Dropdown trigger wrapper. */
  dropdownTrigger: string
  /** Dropdown item icon spacing. */
  dropdownItemIcon: string
  /** Dropdown item label (fills remaining space). */
  dropdownItemLabel: string
  /** Dropdown item shortcut text. */
  dropdownItemShortcut: string
  /** Dropdown item disabled state. */
  dropdownItemDisabled: string

  // ---- Tooltip tokens ----

  /** Tooltip trigger wrapper. */
  tooltipTrigger: string

  // ---- Avatar sub-element tokens ----

  /** Avatar initials text styling. */
  avatarInitials: string
  /** Avatar fallback icon sizing. */
  avatarFallbackIcon: string
  /** Avatar square (non-rounded) variant. */
  avatarSquare: string

  // ---- Badge tokens ----

  /** Badge square (non-rounded) variant. */
  badgeSquare: string

  // ---- Skeleton sub-element tokens ----

  /** Skeleton text line container. */
  skeletonTextContainer: string
  /** Skeleton circle shape. */
  skeletonCircle: string
  /** Skeleton wave animation variant. */
  skeletonWave: string
  /** Skeleton no-animation variant. */
  skeletonNone: string

  // ---- Typography utility tokens ----

  /** Right-aligned text. */
  textRight: string

  // ---- Theme surface tokens ----

  /** Full-page background with default text color (light/dark aware). */
  page: string
  /** Card/panel surface background (light/dark aware). */
  surface: string
  /** Recessed/secondary surface background (e.g. tab bars, inputs, sidebars). */
  surfaceSecondary: string
  /** App header bar: surface + bottom border + subtle shadow. */
  headerBar: string
  /** Right-side drawer panel: fixed, full-height, scrollable. */
  drawer: string
  /** Composed after {@link drawer}: docks the drawer on the left edge instead of the right. */
  drawerLeft: string

  // ---- Text color tokens ----

  /** De-emphasized text (e.g. labels, secondary info). */
  textMuted: string
  /** Very subtle text (e.g. footer, icon color). */
  textSubtle: string
  /** Primary brand color text (e.g. links, active labels). */
  textPrimary: string
  /**
   * Readable text colour for content sitting on {@link bgPrimaryContainer}.
   *
   * The counterpart the theme guarantees contrast against — see the note on
   * `bgPrimaryContainer`. Note it is NOT interchangeable with `textPrimary`:
   * some themes build a dark primary container and give this a light value, so
   * pairing it with a light tint inverts the problem (measured at 1.07:1 in one
   * flagship). Always use the two together.
   */
  textOnPrimaryContainer: string
  /** Success state text color. */
  textSuccess: string
  /** Warning state text color. */
  textWarning: string
  /** Error-state text color. */
  textError: string

  // ---- Semantic tone classes ----

  /** Text colour of a semantic tone: status text, a tinted icon, a trend arrow. */
  textTone(tone: ColorVariant): string
  /**
   * Background of a semantic tone. Solid by default (a status dot, a filled chip; put text on it with
   * {@link UIClassMap.textOnTone}); `{ subtle: true }` gives the theme's light tint of the tone (a highlighted row,
   * a callout, a note's paper colour), on which body text stays readable.
   */
  bgTone(tone: ColorVariant, opts?: { subtle?: boolean }): string
  /** Border colour of a semantic tone. */
  borderTone(tone: ColorVariant): string
  /** Readable text on a solid {@link UIClassMap.bgTone} background (the theme's inverse text colour). */
  textOnTone: string
  /** Background in the theme's overlay colour: a scrim over media, such as a lightbox or a video's controls. */
  bgScrim: string

  // ---- Border tokens ----

  /** Bottom border in theme border color. */
  borderB: string
  /** Top border in theme border color. */
  borderT: string
  /** Right border in theme border color. */
  borderR: string
  /** Left border in theme border color. */
  borderL: string
  /** All-sides border in theme border color. */
  borderAll: string
  /** Primary-colored bottom border (e.g. active tab indicator). */
  borderBPrimary: string
  /** Primary-colored top border accent (e.g. highlighted pricing card). */
  borderTPrimary: string

  // ---- Background utility tokens ----

  /** Subtle error background for banners/notifications. */
  bgErrorSubtle: string
  /** Border color used as element background (e.g. resize handles, separators). */
  bgBorder: string
  /** Subtle primary-tinted background (e.g. icon halo, callout banner). */
  bgPrimarySubtle: string
  /**
   * Primary-tinted container background, paired with {@link textOnPrimaryContainer}.
   *
   * Use this pair — never `bgPrimarySubtle` + `textPrimary` — whenever TEXT sits
   * on a primary tint. The brand colour as text on a 10% tint of itself is only
   * legible when the brand is already dark: measured across the flagship themes,
   * an amber brand scores 1.98:1 there and no shade of the hue fixes it, because
   * darkening enough for the tint breaks the button fill it also has to serve.
   * The container pair is defined per theme precisely so both sides move
   * together, and it clears 4.5:1 in 130 of 133 flagship themes.
   */
  bgPrimaryContainer: string
  /** Solid primary background (e.g. CTA fill). */
  bgPrimary: string
  /** Pure white background (uses `--color-surface-container-lowest` if defined). */
  bgWhite: string

  // ---- Premium typography utilities ----

  /** Italic style for emphasized headlines (e.g. tier name in pricing card). */
  italic: string
  /** ALL CAPS letter transform for eyebrow labels. */
  uppercase: string
  /** Wide letter-spacing for caps eyebrow / button labels. */
  trackingWide: string

  // ---- Premium decoration tokens ----

  /** Linear gradient using the app's primary color (e.g. hero CTAs). */
  gradientPrimary: string
  /** Soft elevation suitable for "lifted" cards (e.g. popular pricing tier). */
  shadowLifted: string

  // ---- Composite style tokens ----

  /** Settings section heading (small, muted). */
  sectionHeading: string
  /** Standard form label (block, small, medium weight, bottom margin). */
  formLabel: string
  /** Small form label variant (extra-small, muted). */
  formLabelSmall: string
  /** Inline text link appearance (hover effect). */
  link: string
  /** Rich text / long-form prose content. */
  prose: string
  /** Thin horizontal divider line. */
  dividerLine: string
  /** Modal overlay backdrop. */
  overlay: string
  /** Fixed bottom footer bar. */
  footerBar: string
  /** Footer link styling (muted, hover highlight). */
  footerLink: string
  /** Footer button styling (borderless, muted, hover highlight). */
  footerButton: string

  // ---- Language selector tokens ----

  /** Language selector grid container (responsive columns, scrollable). */
  languageGrid: string
  /** Language option item (default/inactive state). */
  languageOption: string
  /** Language option item (active/selected state). */
  languageActive: string
  /** Trigger button for `<LanguagePicker />` (globe icon + current locale name). */
  languagePickerTrigger: string

  // ---- Typography utilities ----

  /** Center-aligned text. */
  textCenter: string

  // ---- Touch / pointer utilities ----

  /**
   * Minimum interactive hit-area for touch (coarse-pointer) devices — WCAG 2.5.5
   * "Target Size". Resolves to a `>=44x44px` minimum that applies ONLY on
   * coarse-pointer devices, so fine-pointer (mouse) layouts keep their compact
   * control sizing. Compose onto small icon buttons/controls that would otherwise
   * be too small to tap reliably on phones/tablets (e.g. the preview toolbar's
   * back/forward/refresh/open and device-frame buttons). On React Native (touch
   * by definition) the bond applies the minimum unconditionally.
   */
  touchTarget: string

  /**
   * Compact coarse-pointer hit-area floor (`>=36x36px`) for inline CTAs inside
   * dense surfaces — banner/notice-card action buttons, chat-card actions —
   * where the full 44px {@link touchTarget} visibly overwhelms the strip or
   * card that hosts them. 36px is still comfortably tappable; reserve the full
   * 44px floor for standalone controls. Like {@link touchTarget} it applies
   * only on coarse-pointer devices (unconditionally on React Native).
   */
  touchTargetCompact: string

  // ---- Logo / brand identity tokens ----

  /** Logo wordmark text styling (size, tracking, case). */
  logoText: string
  /** Logo icon color (primary brand color). */
  logoIcon: string

  // ---- Header layout tokens ----

  /** Fixed header positioning (fixed, full-width, high z-index). */
  headerFixed: string
  /** Main header inner container (max-width, height, padding). */
  headerInner: string

  // ---- Auth page layout tokens ----

  /** Auth page header inner container (full-width, no max-width). */
  authHeaderInner: string
  /** Auth page body: centered content area. */
  authPageBody: string
  /** Auth form narrow container (max-width, centered). */
  authFormWrapper: string
  /** Auth form field spacing (bottom margin). */
  authField: string
  /** Spacing after auth submit area (top margin). */
  authAfterSubmit: string

  // ---- Auth button layout tokens ----

  /** Flex row container for auth form buttons. */
  authButtonRow: string
  /** Back button sizing in auth forms. */
  authBackButton: string
  /** Submit button sizing next to back button. */
  authSubmitButton: string
  /** Login page signup button (half-width, left). */
  authLoginSignup: string
  /** Login page submit button (half-width, right). */
  authLoginSubmit: string
  /** Login submit full-width (when logging in). */
  authLoginSubmitFull: string
  /** Hidden state for login signup button. */
  authHidden: string
  /** Forward arrow icon spacing. */
  authArrowIcon: string

  // ---- App layout tokens ----

  /** Main app content padding (header/footer offsets). */
  appLayout: string

  /** Flex grow to fill available space (`flex: 1`). */
  flex1: string

  // ---- OAuth tokens ----

  /** OAuth provider name label (fallback when no icon). */
  oauthProviderLabel: string

  // ---- Layout pattern tokens ----

  /** PageShell root container (flex, full screen). */
  pageShell: string
  /** PageShell sidebar panel. */
  pageShellSidebar: string
  /** PageShell sidebar collapsed state (narrow width). */
  pageShellSidebarCollapsed: string
  /** PageShell top bar strip. */
  pageShellTopbar: string
  /** PageShell main content area (scrollable). */
  pageShellContent: string
  /** PageShell sidebar toggle button. */
  pageShellSidebarToggle: string
  /** SidebarUserCard trigger button: full-width, left-aligned, rounded, tonal surface with hover. */
  sidebarUserCardTrigger: string
  /** UserMenuPopover trigger button: the SidebarUserCard trigger look plus a border. */
  userMenuPopoverTrigger: string
  /** UserMenuPopover panel: opens upward above its trigger, rounded, bordered, above page content. */
  userMenuPopoverPanel: string
  /** UserMenuPopover panel header: the divider under the user's name and email. */
  userMenuPopoverHeader: string
  /** UserMenuPopover sign-out button: left-aligned, rounded, error-tinted hover. */
  userMenuPopoverSignOut: string
  /** EmptyState root container (centered column). */
  emptyState: string
  /** EmptyState icon/illustration wrapper. */
  emptyStateIcon: string
  /** EmptyState heading text. */
  emptyStateTitle: string
  /** EmptyState description text. */
  emptyStateDescription: string
  /** EmptyState action slot. */
  emptyStateAction: string
  /** PageHeader root container. */
  pageHeader: string
  /** PageHeader title text. */
  pageHeaderTitle: string
  /** PageHeader description text. */
  pageHeaderDescription: string
  /** PageHeader action buttons container. */
  pageHeaderActions: string
  /** PageHeader breadcrumb trail container. */
  pageHeaderBreadcrumbs: string
  /** PageHeader breadcrumb item link/text. */
  pageHeaderBreadcrumbItem: string
  /** PageHeader breadcrumb separator character. */
  pageHeaderBreadcrumbSeparator: string

  // ---- Search UI tokens (SearchBox, SearchResults, QuickSearch) ----

  /** SearchBox field: the bordered bar holding the icon, the input and its actions; focus ring via focus-within. */
  searchField: string
  /** SearchBox leading icon slot. */
  searchFieldIcon: string
  /** SearchBox text input: borderless, fills the bar, left-aligned, visible placeholder. */
  searchFieldInput: string
  /** SearchBox trailing slot: the clear button and the shortcut hint. */
  searchFieldActions: string
  /** SearchBox icon-only clear button. */
  searchFieldClear: string
  /** SearchBox status row under the field: filter chips at the left, the count and tips at the right. */
  searchStatusRow: string
  /** SearchBox syntax tips line. */
  searchTips: string
  /** A key cap (`/`, `↵`). */
  kbd: string
  /** A removable filter chip (`category: auth ×`). */
  filterChip: string
  /** Added to a filter chip that EXCLUDES its value. */
  filterChipNegated: string
  /** The × inside a filter chip. */
  filterChipRemove: string
  /** SearchResults list container: bordered, rows divided. */
  resultList: string
  /** One result row. */
  resultItem: string
  /** Added to the keyboard- or pointer-active result row. */
  resultItemActive: string
  /** A result row's body: the link that fills the row. */
  resultBody: string
  /** A result row's title. */
  resultTitle: string
  /** Added to a result title that is code (a package name). */
  resultTitleMono: string
  /** A result row's meta line (type · category · related). */
  resultMeta: string
  /** A result row's description, clamped to two lines. */
  resultDescription: string
  /** A matched term inside a result. */
  resultMark: string
  /** A result row's trailing action slot. */
  resultAction: string
  /** A results empty state. */
  resultEmpty: string

  // ---- Feature component tokens ----

  /** Glyph-font icon (Material Symbols Outlined); the text content is the icon name. */
  iconGlyphFont: string

  // -- auth-brand-header --

  /** AuthBrandHeaderChip square-corner variant (`chipShape="square"`). */
  authBrandHeaderChipSquare: string
  /** AuthBrandHeaderChip elevated shadow tinted with the primary color. */
  authBrandHeaderChipShadow: string
  /** AuthBrandHeaderChip glyph icon color (white on the colored backdrop). */
  authBrandHeaderChipIcon: string
  /** AuthBrandHeaderWordmark heading text: extra-bold, tight tracking, on-surface. */
  authBrandHeaderWordmark: string
  /** AuthBrandHeaderTagline text color (secondary surface-variant ink). */
  authBrandHeaderTagline: string

  // -- auth-shell --

  /** AuthShellContainer full-screen base: relative, clipped, page background + on-surface ink. */
  authShellContainer: string
  /** AuthShellDecoration layer: absolute, full-inset, behind content, ignores pointer events. */
  authShellDecoration: string
  /** AuthShellCard default glass surface: rounded, translucent, blurred, elevated shadow. */
  authShellCardSurface: string
  /** AuthShellCard outer `<main>` wrapper: card max width, stacked above decoration. */
  authShellCardOuter: string
  /** AuthShellHeading eyebrow tag: small caps, wide tracking, secondary ink. */
  authShellHeadingEyebrow: string
  /** AuthShellHeading title: tight tracking, on-surface ink, centered. */
  authShellHeadingTitle: string
  /** AuthShellHeading subheading: secondary ink, centered, narrow measure. */
  authShellHeadingSub: string
  /** AuthShellFooter: secondary ink, hairline top divider, spaced off the card content. */
  authShellFooter: string
  /** AuthShellBackLink paragraph: secondary ink. */
  authShellBackLink: string
  /** AuthShellBackLink anchor: primary ink on hover with a color transition. */
  authShellBackLinkAnchor: string
  /** AuthShellPanel aside: hidden on phones, flex row from the lg breakpoint up. */
  authShellPanel: string

  // -- chatbot-tester --

  /** ChatbotTester bot-picker header row: gap + hairline bottom divider. */
  chatbotTesterBotBar: string
  /** ChatbotTester bot-picker `<select>`: tonal surface, rounded, focus ring. */
  chatbotTesterBotSelect: string
  /** ChatbotTesterInput composer row: hairline top divider. */
  chatbotTesterInputRow: string
  /** ChatbotTesterInput textarea: border, rounded, focus ring, no resize, dimmed when disabled. */
  chatbotTesterInputField: string
  /** ChatbotTesterMessages scrollable transcript pane. */
  chatbotTesterMessageList: string
  /** ChatbotTesterMessages bubble shape: rounded, message-width cap, preserved whitespace. */
  chatbotTesterMessageBubble: string
  /** ChatbotTesterMessages user bubble fill + ink. */
  chatbotTesterMessageBubbleUser: string
  /** ChatbotTesterMessages assistant bubble fill + ink. */
  chatbotTesterMessageBubbleBot: string
  /** ChatbotTesterMessages timestamp inside a user bubble. */
  chatbotTesterMessageTimeUser: string
  /** ChatbotTesterMessages timestamp inside an assistant bubble. */
  chatbotTesterMessageTimeBot: string
  /** ChatbotTesterMessages typing indicator while a reply is pending. */
  chatbotTesterTypingIndicator: string

  // -- data-table-ui --

  /** DataTableCard outer card shell: lowest surface, rounded, clipped, shadow. */
  dataTableCardShell: string
  /** DataTableCard title heading ink. */
  dataTableCardTitle: string
  /** DataTableCard horizontal scroll wrapper around the table. */
  dataTableCardScroller: string
  /** DataTableCard `<table>`: left-aligned cells, collapsed borders. */
  dataTableCardTable: string
  /** DataTableCard header row: low container surface, hairline bottom divider. */
  dataTableCardHead: string
  /** DataTableCard `<th>`: tiny heavy caps with wide tracking, secondary ink. */
  dataTableCardHeaderCell: string
  /** DataTableCard `<tbody>`: hairline row dividers in the container color. */
  dataTableCardBody: string
  /** DataTableCard skeleton loading bar: low surface, rounded, pulsing. */
  dataTableCardSkeletonBar: string
  /** DataTableCard empty-state cell ink. */
  dataTableCardEmptyCell: string
  /** DataTableCard row hover fill + transition (clickable rows). */
  dataTableCardRowHover: string

  // -- faceted-search --

  /** FacetedSearchBar container: fixed under the top nav, hairline divider, scrollable without a scrollbar. */
  facetedSearchBar: string
  /** FilterPill dropdown panel: high container surface, rounded, shadowed, above the page. */
  facetedSearchPillPanel: string
  /** FilterPill dropdown panel docked to the trigger's right edge. */
  facetedSearchPillPanelRight: string
  /** FilterPill dropdown panel docked to the trigger's left edge. */
  facetedSearchPillPanelLeft: string

  // -- hero-metric-card --

  /** HeroMetricCard value figure: single-line height for huge numerals. */
  heroMetricCardValue: string

  // -- kpi-card --

  /** KpiCard 4px left-edge accent bar width. */
  kpiCardAccentLeft: string
  /** KpiCard 4px top-edge accent bar width. */
  kpiCardAccentTop: string
  /** KpiCard accent bar default color. */
  kpiCardAccentColor: string
  /** KpiCard title in uppercase-label mode: small caps, wide tracking, secondary ink. */
  kpiCardTitleUppercase: string
  /** KpiCard hover lift: slight rise + transform transition. */
  kpiCardHoverLift: string

  // -- legal-pages --

  /** ContentPageShell page root: background, on-surface ink, body font. */
  legalPagesShell: string
  /** ContentPageShell hero band: relative, clipped. */
  legalPagesHero: string
  /** ContentPageShell hero decorative glow orb: off-corner, blurred, non-interactive. */
  legalPagesHeroGlow: string
  /** ContentPageShell hero content wrapper above the glow. */
  legalPagesHeroContent: string
  /** ContentPageShell hero eyebrow: label font, caps, wide tracking, primary ink. */
  legalPagesHeroEyebrow: string
  /** ContentPageShell hero title: display font, tight tracking. */
  legalPagesHeroTitle: string
  /** ContentPageShell hero subtitle: body font, secondary ink. */
  legalPagesHeroSubtitle: string
  /** ContentPageShell content surface card: rounded, elevated, hairline border. */
  legalPagesContentCard: string

  // -- message-preview --

  /** MessagePreview avatar wrapper: relative, never shrinks. */
  messagePreviewAvatarWrap: string
  /** MessagePreview initials avatar: primary tint fill + primary ink. */
  messagePreviewAvatar: string
  /** MessagePreview presence dot: anchored to the avatar's corner, ringed in the surface color. */
  messagePreviewPresenceDot: string
  /** MessagePreview presence dot fill: online (green). */
  messagePreviewPresenceOnline: string
  /** MessagePreview presence dot fill: away (amber). */
  messagePreviewPresenceAway: string
  /** MessagePreview presence dot fill: offline (gray). */
  messagePreviewPresenceOffline: string
  /** MessagePreview contact name: on-surface ink, single line with ellipsis. */
  messagePreviewName: string
  /** MessagePreview timestamp: secondary ink, never shrinks, tabular figures. */
  messagePreviewTimestamp: string
  /** MessagePreview channel icon ink. */
  messagePreviewChannelIcon: string
  /** MessagePreview snippet line: secondary ink, single line, fills remaining width. */
  messagePreviewText: string
  /** MessagePreview unread pip: primary fill, white figures, fixed minimum footprint. */
  messagePreviewUnreadPip: string
  /** MessagePreview row: color transition, hairline bottom divider. */
  messagePreviewRow: string
  /** MessagePreview active row: primary tint fill + thick primary leading edge. */
  messagePreviewRowActive: string
  /** MessagePreview inactive row hover fill. */
  messagePreviewRowHover: string

  // -- node-editor-panel --

  /** NodeEditorPanel aside: low container surface, hairline left divider. */
  nodeEditorPanelAside: string
  /** NodeEditorPanel header row: hairline bottom divider. */
  nodeEditorPanelHeader: string
  /** NodeEditorPanel title: headline font, on-surface ink. */
  nodeEditorPanelTitle: string
  /** NodeEditorPanel scrollable body. */
  nodeEditorPanelBody: string
  /** NodeEditorPanel footer row: hairline top divider. */
  nodeEditorPanelFooter: string
  /** NodeEditorRadioGroup selected option tile. */
  nodeEditorPanelOptionSelected: string
  /** NodeEditorRadioGroup unselected option tile. */
  nodeEditorPanelOption: string
  /** NodeEditorRadioGroup option label ink (selected). */
  nodeEditorPanelOptionLabelSelected: string
  /** NodeEditorRadioGroup option label ink (unselected). */
  nodeEditorPanelOptionLabel: string
  /** NodeEditorRadioGroup custom radio ring: bordered circle, centered contents. */
  nodeEditorPanelRadioRing: string
  /** NodeEditorRadioGroup ring border (selected). */
  nodeEditorPanelRadioRingSelected: string
  /** NodeEditorRadioGroup ring border (unselected). */
  nodeEditorPanelRadioRingIdle: string
  /** NodeEditorSection label: tiny caps, wide tracking, secondary ink. */
  nodeEditorPanelSectionLabel: string
  /** NodeEditorSlider value chip: mono font, primary ink on a primary tint. */
  nodeEditorPanelSliderValue: string
  /** NodeEditorSlider range track: lowest surface, rounded, primary accent thumb. */
  nodeEditorPanelSliderTrack: string
  /** NodeEditorToggle row: container surface, rounded, primary-tinted border. */
  nodeEditorPanelToggleRow: string
  /** NodeEditorToggle leading group (icon tile + text) gap. */
  nodeEditorPanelToggleGroup: string
  /** NodeEditorToggle icon tile: primary tint fill, rounded, primary ink. */
  nodeEditorPanelToggleIconTile: string
  /** NodeEditorToggle title ink. */
  nodeEditorPanelToggleTitle: string
  /** NodeEditorToggle subtitle: tiny, secondary ink. */
  nodeEditorPanelToggleSubtitle: string

  // -- notification-feed --

  /** NotificationFeed list: vertical rhythm between cards. */
  notificationFeedList: string
  /** NotificationFeed unread card accent: thick primary leading edge. */
  notificationFeedUnreadAccent: string
  /** NotificationFeed icon tile: 40×40 primary container circle. */
  notificationFeedIconTile: string
  /** NotificationFeed timestamp: never wraps. */
  notificationFeedTimestamp: string

  // -- settings-panel --

  /** SettingsPanel two-factor secret readout: centered, breaks anywhere. */
  settingsPanelTwoFactorSecret: string

  // -- spreadsheet-grid --

  /** SpreadsheetGrid root: surface fill, on-surface ink, no text selection. */
  spreadsheetGridRoot: string
  /** SpreadsheetGrid root outer border. */
  spreadsheetGridRootBorder: string
  /** SpreadsheetGrid top-left corner box (gutter × header crossing). */
  spreadsheetGridCorner: string
  /** SpreadsheetGrid frozen lane strip (column-header row, row-number gutter). */
  spreadsheetGridLane: string
  /** SpreadsheetGrid header/gutter cell: hairline right+bottom dividers, secondary ink. */
  spreadsheetGridHeaderCell: string
  /** SpreadsheetGrid data cell: hairline right+bottom dividers. */
  spreadsheetGridCellBorder: string
  /** SpreadsheetGrid selected cell fill. */
  spreadsheetGridCellSelected: string
  /** SpreadsheetGrid selection anchor cell outline. */
  spreadsheetGridCellAnchor: string
  /** SpreadsheetGrid in-cell editor input. */
  spreadsheetGridCellEditor: string
  /** SpreadsheetGrid cell content: padded, single line with ellipsis. */
  spreadsheetGridCellContent: string

  // -- status-badge --

  /** StatusPill dot fill for the `neutral` kind: the theme's outline colour, no tone of its own. */
  statusDotNeutral: string

  // -- status-timeline --

  /** StatusTimeline list: vertical rhythm between steps. */
  statusTimelineList: string
  /** StatusTimeline step dot: 8×8 circle. */
  statusTimelineDot: string
  /** StatusTimeline step dot fill (unreached steps). */
  statusTimelineDotIdle: string

  // -- storefront-chrome --

  /** StorefrontAnnouncementBar strip: dark slate fill, white ink, slim vertical padding. */
  storefrontChromeAnnouncementBar: string
  /** StorefrontAnnouncementBar CTA link: underlined, green on hover. */
  storefrontChromeAnnouncementLink: string
  /** StorefrontFooter panel: slate fill (black in dark theme), top divider, offset below content. */
  storefrontChromeFooter: string
  /** StorefrontFooter link columns: four across from the md breakpoint. */
  storefrontChromeFooterColumns: string
  /** StorefrontFooter brand block column span. */
  storefrontChromeFooterBrandCol: string
  /** StorefrontFooter brand wordmark: black weight, white ink. */
  storefrontChromeFooterBrand: string
  /** StorefrontFooter tagline: slate ink, body font, relaxed leading. */
  storefrontChromeFooterTagline: string
  /** StorefrontFooter column heading ink. */
  storefrontChromeFooterHeading: string
  /** StorefrontFooter link: slate ink, green on hover. */
  storefrontChromeFooterLink: string
  /** StorefrontFooter copyright row divider. */
  storefrontChromeFooterDivider: string
  /** StorefrontFooter copyright ink. */
  storefrontChromeFooterCopyright: string
  /** StorefrontTopNav header: white surface (slate in dark theme), sticky, bordered, shadowed. */
  storefrontChromeTopNav: string
  /** StorefrontTopNav inner nav container max width. */
  storefrontChromeTopNavInner: string
  /** StorefrontTopNav brand wordmark weight. */
  storefrontChromeTopNavBrand: string
  /** StorefrontTopNav links row: hidden on phones, flex with wide gaps from md. */
  storefrontChromeTopNavLinks: string
  /** StorefrontTopNav link (active): body font, primary underline bar. */
  storefrontChromeTopNavLinkActive: string
  /** StorefrontTopNav link (inactive): body font, gray ink, primary on hover. */
  storefrontChromeTopNavLink: string
  /** StorefrontTopNav icon action: gray ink, primary on hover, pressed feedback, relative for the badge. */
  storefrontChromeTopNavAction: string
  /** StorefrontTopNav action badge: primary fill, white figures, anchored to the corner. */
  storefrontChromeTopNavBadge: string
  /** StorefrontTopNav profile dropdown menu: white surface, bordered, rounded, shadowed, above the page. */
  storefrontChromeTopNavMenu: string
  /** StorefrontTopNav profile menu item: block, gray ink, subtle hover fill. */
  storefrontChromeTopNavMenuItem: string
  /** StorefrontTopNav profile menu sign-out divider color. */
  storefrontChromeTopNavMenuDivider: string

  // -- top-nav-layout --

  /** TopNavLayout page root: background, on-surface ink, antialiased. */
  topNavLayoutRoot: string
  /** TopNavLayout header: sticky, surface fill, subtle shadow. */
  topNavLayoutHeader: string
  /** TopNavLayout nav item pill: rounded, color transition. */
  topNavLayoutNavItem: string
  /** TopNavLayout nav item hover (inactive): container fill, on-surface ink. */
  topNavLayoutNavItemIdle: string
  /** TopNavLayout nav item label: hidden on phones, inline from md. */
  topNavLayoutNavItemLabel: string

  // -- transactions-table --

  /** TransactionsTable outer card shell (also the loading/error/empty panels): lowest surface, rounded, clipped, shadow. */
  transactionsTableShell: string
  /** TransactionsTable skeleton loading row: low surface, rounded, pulsing. */
  transactionsTableSkeletonRow: string
  /** TransactionsTable tertiary ink (error text, outgoing amounts). */
  transactionsTableTertiaryText: string
  /** TransactionsTable horizontal scroll wrapper around the table. */
  transactionsTableScroller: string
  /** TransactionsTable `<table>`: left-aligned cells, collapsed borders. */
  transactionsTableTable: string
  /** TransactionsTable header row: half-tint container surface, no borders. */
  transactionsTableHeadRow: string
  /** TransactionsTable `<th>`: headline font, caps, wide tracking, slate ink. */
  transactionsTableHeaderCell: string
  /** TransactionsTable `<tbody>`: invisible row dividers. */
  transactionsTableBody: string
  /** TransactionsTable row hover fill + transition. */
  transactionsTableRow: string
  /** TransactionsTable date cell ink. */
  transactionsTableDateCell: string
  /** TransactionsTable description cell row gap. */
  transactionsTableDescriptionRow: string
  /** TransactionsTable description text ink. */
  transactionsTableDescription: string
  /** TransactionsTable category chip: tiny caps with wider tracking. */
  transactionsTableCategoryChip: string
  /** TransactionsTable account cell: slate ink, italic. */
  transactionsTableAccountCell: string
  /** TransactionsTable amount cell font. */
  transactionsTableAmountCell: string

  // -- weather-card --

  /** WeatherCard hero: primary gradient fill, rounded, white ink, clipped, deep shadow. */
  weatherCardHero: string
  /** WeatherCard content wrapper above the decorative glows. */
  weatherCardContent: string
  /** WeatherCard eyebrow: caps, wide tracking, fixed-primary ink. */
  weatherCardEyebrow: string
  /** WeatherCard location title: tight tracking, white ink. */
  weatherCardLocation: string
  /** WeatherCard region line: mono, caps, wide tracking, softened white. */
  weatherCardRegion: string
  /** WeatherCard alert badge (watch tone): warning tint fill, white ink. */
  weatherCardAlertWatch: string
  /** WeatherCard alert badge (warning tone): error tint fill, white ink. */
  weatherCardAlertWarning: string
  /** WeatherCard alert badge (emergency tone): strong error fill, white ink. */
  weatherCardAlertEmergency: string
  /** WeatherCard alert badge text: tiny caps, wide tracking, frosted. */
  weatherCardAlertBadge: string
  /** WeatherCard temperature figure: tabular white numerals. */
  weatherCardTemperature: string
  /** WeatherCard condition pill: frosted white fill, blurred, hairline border. */
  weatherCardConditionPill: string
  /** WeatherCard feels-like label ink. */
  weatherCardFeelsLike: string
  /** WeatherCard high/low chip: frosted white fill, blurred, tabular numerals. */
  weatherCardHighLowChip: string
  /** WeatherCard updated stamp: mono, caps, wide tracking, dim white. */
  weatherCardUpdated: string
  /** WeatherCard large decorative glow orb. */
  weatherCardGlowLarge: string
  /** WeatherCard small decorative glow orb. */
  weatherCardGlowSmall: string
}
