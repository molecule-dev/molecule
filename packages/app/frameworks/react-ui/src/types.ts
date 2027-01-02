/**
 * Type re-exports for `@molecule/app-ui-react`.
 *
 * @module
 */

import type { ReactNode } from 'react'

import type * as Core from '@molecule/app-ui'
import type {
  BoxProps,
  DataAttributes,
  ForwardedElementProps,
  HTMLElementProps,
  ToastProps as CoreToastProps,
  TooltipProps as CoreTooltipProps,
} from '@molecule/app-ui'

type BoxRoot = ForwardedElementProps<BoxProps<ReactNode>, 'children' | 'style'>
type OverlayRootProps = Pick<
  HTMLElementProps,
  Extract<keyof BoxRoot, keyof HTMLElementProps> | 'style' | 'testId' | 'automationId'
> &
  DataAttributes

/** Toast's root box attributes and notification content. */
export interface ToastProps
  extends
    Omit<OverlayRootProps, 'title'>,
    Omit<CoreToastProps, keyof HTMLElementProps | 'children'> {
  /** The displayed notification heading. */
  title?: CoreToastProps['title']
  /** Message shown when no description was supplied. */
  children?: ReactNode
}

/** Tooltip's root box attributes and the trigger that shows its content. */
export interface TooltipProps
  extends
    OverlayRootProps,
    Omit<CoreTooltipProps, keyof HTMLElementProps | 'children' | 'content'> {
  /** The tooltip's content. */
  content: ReactNode
  /** The trigger whose focus or hover reveals the tooltip. */
  children: ReactNode
}

/** Renderer-neutral content props accept React nodes in this adapter. */
type WithNodes<Props, Slots extends string> = {
  [Key in keyof Props]: Key extends Slots ? ReactNode : Props[Key]
} & {
  [Key in Exclude<Slots, keyof Props>]?: ReactNode
}

/** Content accepted by the React renderer (`ReactNode`). */
export type Children = ReactNode
/** Badge with React `children?: ReactNode`, `color`, `variant`, `size`, `rounded`, and `HTMLElementProps`. */
export type BadgeProps = WithNodes<Core.BadgeProps, 'children'>
/** Button content, icons (`ReactNode`) and shared activation handlers. */
export type ButtonProps = WithNodes<Core.ButtonProps, 'children' | 'leftIcon' | 'rightIcon'>
/** Card with React children. */
export type CardProps = WithNodes<Core.CardProps, 'children'>
/** Content for a card header, title, description, body or footer. */
export type CardSectionProps = WithNodes<Core.CardSectionProps, 'children'>
/** Width-constrained container with React children. */
export type ContainerProps = WithNodes<Core.ContainerProps, 'children'>
/** Empty state with a React illustration, action, and forwarded root DOM attributes. */
export interface EmptyStateProps
  extends
    Omit<OverlayRootProps, 'title'>,
    Omit<
      WithNodes<Core.EmptyStateProps, 'icon' | 'action' | 'children'>,
      'className' | 'style' | 'testId' | 'automationId'
    > {}
/** Dropdown with additional React content inside the menu. */
export type DropdownProps<T = string> = WithNodes<Core.DropdownProps<T>, 'children'>
/** Flex layout with React children. */
export type FlexProps = WithNodes<Core.FlexProps, 'children'>
/** Labeled wrapper for a field and its validation message. */
export type FormFieldProps = WithNodes<Core.FormFieldProps, 'children'>
/**
 * Form with React `children?: ReactNode`, `submitting?: boolean`, and shared submit handlers:
 * `onFormSubmit(data: Record<string, unknown>, meta?: FormSubmitMeta)` (including clicked named
 * submitter in `data` and `meta?.submitter`) plus `onSubmit` / `onReset`. `Form` also accepts
 * `submitError?: unknown` via `ReactFormProps`.
 */
export type FormProps = WithNodes<Core.FormProps, 'children'>
/** Grid layout with React children. */
export type GridProps = WithNodes<Core.GridProps, 'children'>
/**
 * Text input with React `leftElement?: ReactNode` and `rightElement?: ReactNode`, typed field
 * change events (`onChange?: EventHandler<KitFieldChangeEvent>` where `event.target.value` is
 * `string`), and direct value callbacks (`onValueChange?: (value: string) => void`).
 */
export type InputProps = WithNodes<Core.InputProps, 'leftElement' | 'rightElement'>
/**
 * Page header with React `actions?: ReactNode` and `children?: ReactNode`, plus `title?: string`
 * (rendered inside an `<h1>` heading element when provided, or omitted when `title` is unset and
 * custom `children` are supplied), `description?: string` (rendered inside a `<p>`), and
 * `breadcrumbs?: Array<{ label: string; href?: string }>`.
 */
export type PageHeaderProps = WithNodes<Core.PageHeaderProps, 'actions' | 'children'>
/** Page shell with sidebar, top bar and main content. */
export type PageShellProps = WithNodes<Core.PageShellProps, 'children' | 'sidebar' | 'topbar'>

export type {
  ReactAccordionProps as AccordionProps,
  ReactAvatarProps as AvatarProps,
  ReactTableProps as TableProps,
  ReactTabsProps as TabsProps,
} from '@molecule/app-react-ui-kit-components'

// Renderer-neutral types retain their shared event contracts.
export type {
  AccordionItem,
  AlertProps,
  BaseProps,
  ButtonElementProps,
  ButtonVariant,
  ChangeEventHandler,
  CheckboxProps,
  ColorVariant,
  CSSProperties,
  EventHandler,
  FocusEventHandler,
  FormElementProps,
  FormEventHandler,
  FormSubmitMeta,
  FormSubmitter,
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
  ModalProps,
  ModalSize,
  MouseEventHandler,
  PaginationProps,
  RadioGroupProps,
  RadioOption,
  SelectElementProps,
  SelectOption,
  SelectProps,
  Size,
  SkeletonProps,
  SpacerProps,
  SpinnerProps,
  SwitchProps,
  TabItem,
  TableColumn,
  TextareaElementProps,
  TextareaProps,
  TooltipPlacement,
} from '@molecule/app-ui'
