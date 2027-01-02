/**
 * Type exports for `@molecule/app-ui-solid`: the `@molecule/app-ui` types, with every prop that
 * holds a node typed as a Solid node (`JSX.Element`).
 *
 * `@molecule/app-ui` types a node prop `Children` (`unknown`), so that every framework can read it.
 * The Solid components take the props below instead, under the same names: a node prop takes
 * plain JSX, never an accessor (`() => <Row />`) or other data. Import these from this package,
 * not from `@molecule/app-ui`, to type a value passed to a component here.
 *
 * @module
 */

import type { JSX } from 'solid-js'

import type {
  AccordionItem as CoreAccordionItem,
  AccordionProps as CoreAccordionProps,
  AlertProps as CoreAlertProps,
  AvatarProps as CoreAvatarProps,
  BadgeProps as CoreBadgeProps,
  ButtonProps as CoreButtonProps,
  CardProps as CoreCardProps,
  CardSectionProps as CoreCardSectionProps,
  CheckboxProps as CoreCheckboxProps,
  ContainerProps as CoreContainerProps,
  DropdownItem as CoreDropdownItem,
  DropdownProps as CoreDropdownProps,
  EmptyStateProps as CoreEmptyStateProps,
  FlexProps as CoreFlexProps,
  FormFieldProps as CoreFormFieldProps,
  FormProps as CoreFormProps,
  GridProps as CoreGridProps,
  InputProps as CoreInputProps,
  ModalProps as CoreModalProps,
  PageHeaderProps as CorePageHeaderProps,
  PageShellProps as CorePageShellProps,
  RadioGroupProps as CoreRadioGroupProps,
  RadioOption as CoreRadioOption,
  SelectProps as CoreSelectProps,
  SwitchProps as CoreSwitchProps,
  TabItem as CoreTabItem,
  TableColumn as CoreTableColumn,
  TableProps as CoreTableProps,
  TabsProps as CoreTabsProps,
  TextareaProps as CoreTextareaProps,
  ToastProps as CoreToastProps,
  TooltipProps as CoreTooltipProps,
} from '@molecule/app-ui'

// The UI types that hold no node, as `@molecule/app-ui` defines them.
export type {
  BaseProps,
  ButtonElementProps,
  // Button
  ButtonVariant,
  ChangeEventHandler,
  ColorVariant,
  // Base types
  CSSProperties,
  EventHandler,
  FocusEventHandler,
  FormElementProps,
  FormEventHandler,
  FormSubmitMeta,
  FormSubmitter,
  HTMLElementProps,
  InputElementProps,
  // Input
  InputType,
  KeyboardEventHandler,
  KitEvent,
  KitFieldChangeEvent,
  KitFocusEvent,
  KitKeyboardEvent,
  KitModifierKeys,
  KitMouseEvent,
  // Modal
  ModalSize,
  MouseEventHandler,
  // Pagination
  PaginationProps,
  SelectElementProps,
  // Select
  SelectOption,
  // Separator
  SeparatorProps,
  Size,
  // Skeleton
  SkeletonProps,
  SpacerProps,
  // Spinner
  SpinnerProps,
  TextareaElementProps,
  // Tooltip
  TooltipPlacement,
} from '@molecule/app-ui'

/** A node a Solid component renders: plain JSX (`@molecule/app-ui`'s `Children`, for Solid). */
export type Children = JSX.Element

/** An accordion item, with its header and content typed as Solid nodes. */
/** Solid types for the renderable slots and props of the shared UI components. */
type WithNodes<P, K extends string> = { [N in keyof P]: N extends K ? JSX.Element : P[N] } & {
  [N in Exclude<K, keyof P>]?: JSX.Element
}

/** Accordion item with Solid header and content nodes. */
export type AccordionItem<T = string> = WithNodes<CoreAccordionItem<T>, 'header' | 'content'>

/** Accordion props, with each item's nodes typed as Solid nodes. */
export type AccordionProps<T = string> = Omit<
  WithNodes<CoreAccordionProps<T>, 'children'>,
  'items'
> & {
  /** The accordion's items. */
  items?: AccordionItem<T>[]
}

/** Alert props, with its children and icon typed as Solid nodes. */
export type AlertProps = Omit<WithNodes<CoreAlertProps, 'children' | 'icon'>, 'onDismiss'> & {
  onDismiss?: (event: MouseEvent) => void
}

/** Avatar props, with its fallback typed as a Solid node. */
export type AvatarProps = WithNodes<CoreAvatarProps, 'fallback' | 'children'>

/** Badge props, with its children typed as Solid nodes. */
export type BadgeProps = WithNodes<CoreBadgeProps, 'children'>

/** Button props, with its children and icons typed as Solid nodes. */
export type ButtonProps = Omit<
  WithNodes<CoreButtonProps, 'children' | 'leftIcon' | 'rightIcon'>,
  'onClick'
> & { onClick?: (event: MouseEvent) => void }

/** Card props, with its children typed as Solid nodes. */
export type CardProps = WithNodes<CoreCardProps, 'children'>

/** Content for a card header, title, description, content or footer, with its children typed as Solid nodes. */
export type CardSectionProps = WithNodes<CoreCardSectionProps, 'children'>

/** Checkbox props, with its label typed as Solid node. */
export type CheckboxProps = WithNodes<CoreCheckboxProps, 'label'>

/** Container props, with its children typed as Solid nodes. */
export type ContainerProps = WithNodes<CoreContainerProps, 'children'>

/** A dropdown item, with its label and icon typed as Solid nodes. */
export type DropdownItem<T = string> = WithNodes<CoreDropdownItem<T>, 'label' | 'icon'>

/** Dropdown props, with its trigger and each item's nodes typed as Solid nodes. */
export type DropdownProps<T = string> = Omit<
  WithNodes<CoreDropdownProps<T>, 'trigger' | 'children'>,
  'items'
> & {
  /** The menu's items. */
  items?: DropdownItem<T>[]
}

/** Empty state props, with its icon and action typed as Solid nodes and root DOM attributes forwarded. */
export type EmptyStateProps = WithNodes<CoreEmptyStateProps, 'icon' | 'action' | 'children'> &
  Omit<JSX.HTMLAttributes<HTMLDivElement>, 'title' | 'children' | 'style'> & {
    [key: `data-${string}`]: string | number | boolean | undefined
  }

/** Flex props, with its children typed as Solid nodes. */
export type FlexProps = WithNodes<CoreFlexProps, 'children'>

/** Form field props, with its children typed as Solid nodes. */
export type FormFieldProps = WithNodes<CoreFormFieldProps, 'children'>

/** Form props, with its children typed as Solid nodes. */
export type FormProps = WithNodes<CoreFormProps, 'children'>

/** Grid props, with its children typed as Solid nodes. */
export type GridProps = WithNodes<CoreGridProps, 'children'>

/** Solid passes the original DOM event to a field's change listener. */
type WithFieldChange<P, T> = Omit<P, 'onChange'> & { onChange?: JSX.ChangeEventHandler<T, Event> }

/** Input props, with its left and right elements typed as Solid nodes. */
export type InputProps = WithFieldChange<
  Omit<WithNodes<CoreInputProps, 'leftElement' | 'rightElement'>, 'onClear'> & {
    onClear?: (event: MouseEvent) => void
  },
  HTMLInputElement
>

/** Textarea props with the native textarea change event. */
export type TextareaProps = WithFieldChange<CoreTextareaProps, HTMLTextAreaElement>

/** Select props with the native select change event. */
export type SelectProps<T = string> = WithFieldChange<CoreSelectProps<T>, HTMLSelectElement>

/** Modal props, with its children and footer typed as Solid nodes. */
export type ModalProps = Omit<WithNodes<CoreModalProps, 'children' | 'footer'>, 'onClose'> & {
  onClose: (event?: MouseEvent) => void
}

/** Page header props, with its actions typed as Solid nodes. */
export type PageHeaderProps = WithNodes<CorePageHeaderProps, 'actions' | 'children'>

/** Page shell props, with its children, sidebar and topbar typed as Solid nodes. */
export type PageShellProps = Omit<
  WithNodes<CorePageShellProps, 'children' | 'sidebar' | 'topbar'>,
  'onSidebarToggle'
> & {
  onSidebarToggle?: (event: MouseEvent) => void
}

/** A radio option, with its label typed as a Solid node. */
export type RadioOption<T = string> = WithNodes<CoreRadioOption<T>, 'label'>

/** Radio group props, with each option's label typed as a Solid node. */
export type RadioGroupProps<T = string> = Omit<CoreRadioGroupProps<T>, 'options'> & {
  /** The group's options. */
  options: RadioOption<T>[]
}

/** Switch props, with its label typed as a Solid node. */
export type SwitchProps = WithNodes<CoreSwitchProps, 'label'>

/** A tab, with its label, content and icon typed as Solid nodes. */
export type TabItem<T = string> = WithNodes<CoreTabItem<T>, 'label' | 'content' | 'icon'>

/** Tabs props, with each tab's nodes typed as Solid nodes. */
export type TabsProps<T = string> = Omit<WithNodes<CoreTabsProps<T>, 'children'>, 'items'> & {
  /** The tabs. */
  items: TabItem<T>[]
}

/** A table column, with its header and the cells its `render` returns typed as Solid nodes. */
export type TableColumn<T> = Omit<WithNodes<CoreTableColumn<T>, 'header'>, 'render'> & {
  /**
   * Renders a cell of this column.
   *
   * @param value - The row's value for the column's key.
   * @param row - The row.
   * @param index - The row's index.
   * @returns The cell's content.
   */
  render?: (value: unknown, row: T, index: number) => JSX.Element
}

/** Table props, with its empty content and each column's nodes typed as Solid nodes. */
export type TableProps<T> = Omit<
  WithNodes<CoreTableProps<T>, 'emptyContent' | 'children'>,
  'columns'
> & {
  /** The table's columns. */
  columns: TableColumn<T>[]
}

/** Toast props, with its children typed as Solid nodes. */
export type ToastProps = WithNodes<CoreToastProps, 'children'>

/** Tooltip props, with its content and children typed as Solid nodes. */
export type TooltipProps = WithNodes<CoreTooltipProps, 'content' | 'children'>
