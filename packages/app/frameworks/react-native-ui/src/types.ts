/** Prop types for controls that deliver renderer-neutral callbacks on React Native. */
import type { ReactNode } from 'react'
import type { TextStyle, ViewStyle } from 'react-native'

import type * as UI from '@molecule/app-ui'

export type {
  ReactAccordionProps as AccordionProps,
  ReactAvatarProps as AvatarProps,
  ReactTableProps as TableProps,
  ReactTabsProps as TabsProps,
} from '@molecule/app-react-ui-kit-components'

type WebHandler = Extract<keyof UI.HTMLElementProps, `on${string}`> | 'onChange' | 'onInput'

/** Exposes the supported notifications and rejects web handlers even in spread props. */
type NativeControlProps<Props, Notification extends WebHandler = never> = Omit<
  Props,
  WebHandler
> & {
  [Name in Extract<keyof Props, WebHandler>]?: Name extends Notification ? () => void : never
}

/** Gives framework-neutral content slots their React rendering contract. */
type Slots<Props, Name extends string> = {
  [Key in keyof Props]: Key extends Name ? ReactNode : Props[Key]
} & {
  [Key in Exclude<Name, keyof Props>]?: ReactNode
}

type ViewProps<Props extends { style?: UI.CSSProperties }> = Omit<Props, 'style'> & {
  style?: ViewStyle
}

/** Form field with React content and an associated control. */
export type FormFieldProps = Slots<UI.FormFieldProps, 'children'>
/** Native form with React content. */
export type FormProps = Slots<UI.FormProps, 'children'>
/** Device and browser dialog with a React body and footer. */
export type ModalProps = Slots<UI.ModalProps, 'children' | 'footer'>
/** Badge with React content. */
export type BadgeProps = Slots<UI.BadgeProps, 'children'>
/** Tooltip with a React trigger and message. */
export type TooltipProps = Slots<UI.TooltipProps, 'children' | 'content'>
/** Container with React children and a native view style. */
export type ContainerProps = ViewProps<Slots<UI.ContainerProps, 'children'>>
/** Grid with React children and a native view style. */
export type GridProps = ViewProps<Slots<UI.GridProps, 'children'>>
/** Spacer with a native view style. */
export type SpacerProps = ViewProps<UI.SpacerProps>
/** Skeleton sized with native view dimensions. */
export type SkeletonProps = Omit<UI.SkeletonProps, 'width' | 'height'> &
  Pick<ViewStyle, 'width' | 'height'>
/** Dropdown with a React trigger, option labels and icons. */
export type DropdownProps<T = string> = Omit<
  Slots<UI.DropdownProps<T>, 'children' | 'trigger'>,
  'items'
> & {
  items?: Slots<UI.DropdownItem<T>, 'icon' | 'label'>[]
}

/** Native button props. `onClick` signals activation. */
export type ButtonProps = NativeControlProps<
  Slots<UI.ButtonProps, 'children' | 'leftIcon' | 'rightIcon'>,
  'onClick'
>

/** Native card props. `onClick` signals activation. */
export type CardProps = NativeControlProps<ViewProps<Slots<UI.CardProps, 'children'>>, 'onClick'>

/** Native checkbox props. Use `onCheckedChange` to receive the new checked state. */
export type CheckboxProps = NativeControlProps<UI.CheckboxProps>

/** Native layout props. `onClick` signals touch release. */
export type FlexProps = NativeControlProps<ViewProps<Slots<UI.FlexProps, 'children'>>, 'onClick'>

/** Native input props. `onValueChange` receives the text, including an empty string on clear. */
export type InputProps = NativeControlProps<
  Omit<Slots<UI.InputProps, 'leftElement' | 'rightElement'>, 'style'>,
  'onFocus' | 'onBlur'
> & {
  style?: TextStyle
}

/** Native picker props. Use `onValueChange` to receive the selected value. */
export type SelectProps<T = string> = NativeControlProps<UI.SelectProps<T>>

/** Native switch props. Use `onCheckedChange` to receive the new checked state. */
export type SwitchProps = NativeControlProps<UI.SwitchProps>

/** Native textarea props. Use `onValueChange` to receive the new text. */
export type TextareaProps = NativeControlProps<UI.TextareaProps, 'onFocus' | 'onBlur'>
