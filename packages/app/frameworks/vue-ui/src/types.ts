/**
 * Type re-exports for `@molecule/app-ui-vue`.
 *
 * @module
 */

import type { VNodeChild } from 'vue'

import type * as Core from '@molecule/app-ui'

type WithNodes<P, K extends keyof P> = { [N in keyof P]: N extends K ? VNodeChild : P[N] }

/** Vue types for the renderable slots and props of the shared UI components. */
export type Children = VNodeChild

/** Alert content and icon, with the click that dismissed it. */
export type AlertProps = Omit<WithNodes<Core.AlertProps, 'children' | 'icon'>, 'onDismiss'> & {
  onDismiss?: (event: MouseEvent) => void
}

/** Avatar dimensions and optional fallback node. */
export type AvatarProps = WithNodes<Core.AvatarProps, 'fallback'>

/** Badge appearance and body. */
export type BadgeProps = WithNodes<Core.BadgeProps, 'children'>

/** Button content, icons and native click handler. */
export type ButtonProps = Omit<
  WithNodes<Core.ButtonProps, 'children' | 'leftIcon' | 'rightIcon'>,
  'onClick'
> & { onClick?: (event: MouseEvent) => void }

/** Card container and its content. */
export type CardProps = WithNodes<Core.CardProps, 'children'>

/** Content for a card header, title, description, body or footer. */
export type CardSectionProps = WithNodes<Core.CardSectionProps, 'children'>

/** Checkbox state and its renderable label. */
export type CheckboxProps = WithNodes<Core.CheckboxProps, 'label'>

/** Layout container with Vue children. */
export type ContainerProps = Omit<WithNodes<Core.ContainerProps, 'children'>, 'maxWidth'> & {
  /** Named ClassMap width. Use style.maxWidth for a CSS length. */
  maxWidth?: Core.ContainerClassOptions['size']
}

/** Empty state with a Vue illustration and action. */
export type EmptyStateProps = WithNodes<Core.EmptyStateProps, 'icon' | 'action'>

/** Flex layout with Vue children. */
export type FlexProps = WithNodes<Core.FlexProps, 'children'>

/** Label, validation message and control for a form field. */
export type FormFieldProps = WithNodes<Core.FormFieldProps, 'children'>

/** Form submission handlers and Vue children. */
export type FormProps = WithNodes<Core.FormProps, 'children'>

/** Grid layout with Vue children. */
export type GridProps = WithNodes<Core.GridProps, 'children'>

/** Page header with a Vue action slot. */
export type PageHeaderProps = WithNodes<Core.PageHeaderProps, 'actions'>

/** Page shell with sidebar, top bar and main content. */
export type PageShellProps = WithNodes<Core.PageShellProps, 'children' | 'sidebar' | 'topbar'>
type FieldEvents = {
  onChange?: (event: Event & Core.KitFieldChangeEvent) => void
  onFocus?: (event: FocusEvent) => void
  onBlur?: (event: FocusEvent) => void
}

/** Text input events, adornments and clear-button handler. */
export type InputProps = Omit<
  WithNodes<Core.InputProps, 'leftElement' | 'rightElement'>,
  keyof FieldEvents | 'onClear'
> &
  FieldEvents & { onClear?: (event: MouseEvent) => void }

/** Multiline input with native change and focus events. */
export type TextareaProps = Omit<Core.TextareaProps, keyof FieldEvents> & FieldEvents

/** Select options with the native field change event. */
export type SelectProps<T = string> = Omit<Core.SelectProps<T>, 'onChange'> &
  Pick<FieldEvents, 'onChange'>

/** Dialog body and footer. Only close-button clicks supply a mouse event. */
export type ModalProps = Omit<WithNodes<Core.ModalProps, 'children' | 'footer'>, 'onClose'> & {
  onClose: (event?: MouseEvent) => void
}

/** Switch state and its renderable label. */
export type SwitchProps = WithNodes<Core.SwitchProps, 'label'>

/** Toast content and dismissal options. */
export type ToastProps = WithNodes<Core.ToastProps, 'children'>

/** Tooltip trigger and floating content. */
export type TooltipProps = WithNodes<Core.TooltipProps, 'content' | 'children'>

/** Accordion header and panel content for one value. */
export type AccordionItem<T = string> = WithNodes<Core.AccordionItem<T>, 'header' | 'content'>

/** Dropdown option with a renderable label and icon. */
export type DropdownItem<T = string> = WithNodes<Core.DropdownItem<T>, 'label' | 'icon'>

/** Tab trigger and panel content for one value. */
export type TabItem<T = string> = WithNodes<Core.TabItem<T>, 'label' | 'icon' | 'content'>

/** Radio option with a renderable label. */
export type RadioOption<T = string> = WithNodes<Core.RadioOption<T>, 'label'>

/** Accordion selection and the items it renders. */
export type AccordionProps<T = string> = Omit<Core.AccordionProps<T>, 'items'> & {
  items: AccordionItem<T>[]
}

/** Dropdown menu with a renderable trigger and items. */
export type DropdownProps<T = string> = Omit<
  WithNodes<Core.DropdownProps<T>, 'trigger'>,
  'items'
> & {
  items: DropdownItem<T>[]
}

/** Controlled or uncontrolled selection across tab items. */
export type TabsProps<T = string> = Omit<Core.TabsProps<T>, 'items'> & { items: TabItem<T>[] }

/** Selection and labelled options for a radio group. */
export type RadioGroupProps<T = string> = Omit<Core.RadioGroupProps<T>, 'options'> & {
  options: RadioOption<T>[]
}

/** Table header and renderer for one column of a row. */
export type TableColumn<T> = Omit<WithNodes<Core.TableColumn<T>, 'header'>, 'render'> & {
  render?: (value: unknown, row: T, index: number) => VNodeChild
}

/** Table rows, columns, and fallback content. */
export type TableProps<T> = Omit<WithNodes<Core.TableProps<T>, 'emptyContent'>, 'columns'> & {
  columns: TableColumn<T>[]
}

export type {
  BaseProps,
  ButtonElementProps,
  ButtonVariant,
  ChangeEventHandler,
  ColorVariant,
  CSSProperties,
  EventHandler,
  FocusEventHandler,
  FormElementProps,
  FormEventHandler,
  HTMLElementProps,
  InputElementProps,
  InputType,
  KeyboardEventHandler,
  KitEvent,
  KitFieldChangeEvent,
  KitFocusEvent,
  KitKeyboardEvent,
  KitModifierKeys,
  KitMouseEvent,
  ModalSize,
  MouseEventHandler,
  PaginationProps,
  SelectElementProps,
  SelectOption,
  Size,
  SkeletonProps,
  SpacerProps,
  SpinnerProps,
  TextareaElementProps,
  TooltipPlacement,
} from '@molecule/app-ui'
