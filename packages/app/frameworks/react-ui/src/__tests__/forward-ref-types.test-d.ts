import {
  type ComponentProps,
  createRef,
  type ForwardRefExoticComponent,
  type LabelHTMLAttributes,
  type PropsWithoutRef,
  type Ref,
  type RefAttributes,
} from 'react'
import { expectTypeOf } from 'vitest'

import type {
  AriaBoolean,
  ElementRole,
  FloatingInputProps,
  ModalProps,
  SkeletonProps,
  SpacerProps,
  TextFieldProps,
} from '@molecule/app-ui'

import type {
  Badge,
  BadgeProps,
  Button,
  ButtonProps,
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardProps,
  CardSectionProps,
  CardTitle,
  Container,
  ContainerProps,
  EmptyState,
  EmptyStateProps,
  Flex,
  FlexProps,
  FloatingInput,
  Form,
  FormField,
  FormFieldProps,
  Grid,
  GridProps,
  Input,
  InputProps,
  Label,
  Modal,
  OptimisticToggleButton,
  OptimisticToggleButtonProps,
  PageHeader,
  PageHeaderProps,
  PageShell,
  PageShellProps,
  Progress,
  ProgressProps,
  ReactFormProps,
  Separator,
  SeparatorProps,
  Skeleton,
  SkeletonCircle,
  SkeletonText,
  Spacer,
} from '../index.js'

// Bidirectional ForwardRefExoticComponent compatibility with named props and ref targets.
expectTypeOf<typeof Card>().toEqualTypeOf<
  ForwardRefExoticComponent<
    PropsWithoutRef<CardProps & { 'data-mol-id'?: string }> & RefAttributes<HTMLDivElement>
  >
>()
expectTypeOf<typeof CardHeader>().toEqualTypeOf<
  ForwardRefExoticComponent<PropsWithoutRef<CardSectionProps> & RefAttributes<HTMLDivElement>>
>()
expectTypeOf<typeof CardTitle>().toEqualTypeOf<
  ForwardRefExoticComponent<PropsWithoutRef<CardSectionProps> & RefAttributes<HTMLHeadingElement>>
>()
expectTypeOf<typeof CardDescription>().toEqualTypeOf<
  ForwardRefExoticComponent<PropsWithoutRef<CardSectionProps> & RefAttributes<HTMLParagraphElement>>
>()
expectTypeOf<typeof CardContent>().toEqualTypeOf<
  ForwardRefExoticComponent<PropsWithoutRef<CardSectionProps> & RefAttributes<HTMLDivElement>>
>()
expectTypeOf<typeof CardFooter>().toEqualTypeOf<
  ForwardRefExoticComponent<PropsWithoutRef<CardSectionProps> & RefAttributes<HTMLDivElement>>
>()
expectTypeOf<typeof Button>().toEqualTypeOf<
  ForwardRefExoticComponent<PropsWithoutRef<ButtonProps> & RefAttributes<HTMLButtonElement>>
>()
expectTypeOf<typeof Input>().toEqualTypeOf<
  ForwardRefExoticComponent<PropsWithoutRef<InputProps> & RefAttributes<HTMLInputElement>>
>()
expectTypeOf<typeof Badge>().toEqualTypeOf<
  ForwardRefExoticComponent<PropsWithoutRef<BadgeProps> & RefAttributes<HTMLSpanElement>>
>()
expectTypeOf<typeof Container>().toEqualTypeOf<
  ForwardRefExoticComponent<PropsWithoutRef<ContainerProps> & RefAttributes<HTMLDivElement>>
>()
expectTypeOf<typeof Flex>().toEqualTypeOf<
  ForwardRefExoticComponent<PropsWithoutRef<FlexProps> & RefAttributes<HTMLDivElement>>
>()
expectTypeOf<typeof Grid>().toEqualTypeOf<
  ForwardRefExoticComponent<PropsWithoutRef<GridProps> & RefAttributes<HTMLDivElement>>
>()
expectTypeOf<typeof Spacer>().toEqualTypeOf<
  ForwardRefExoticComponent<PropsWithoutRef<SpacerProps> & RefAttributes<HTMLDivElement>>
>()
expectTypeOf<typeof Form>().toEqualTypeOf<
  ForwardRefExoticComponent<PropsWithoutRef<ReactFormProps> & RefAttributes<HTMLFormElement>>
>()
expectTypeOf<typeof FormField>().toEqualTypeOf<
  ForwardRefExoticComponent<PropsWithoutRef<FormFieldProps> & RefAttributes<HTMLDivElement>>
>()
expectTypeOf<typeof Label>().toEqualTypeOf<
  ForwardRefExoticComponent<
    PropsWithoutRef<
      Omit<LabelHTMLAttributes<HTMLLabelElement>, 'role' | 'aria-invalid'> & {
        role?: ElementRole
        'aria-invalid'?: AriaBoolean
        required?: boolean
      }
    > &
      RefAttributes<HTMLLabelElement>
  >
>()
expectTypeOf<typeof PageHeader>().toEqualTypeOf<
  ForwardRefExoticComponent<PropsWithoutRef<PageHeaderProps> & RefAttributes<HTMLDivElement>>
>()
expectTypeOf<typeof PageShell>().toEqualTypeOf<
  ForwardRefExoticComponent<PropsWithoutRef<PageShellProps> & RefAttributes<HTMLDivElement>>
>()
expectTypeOf<typeof EmptyState>().toEqualTypeOf<
  ForwardRefExoticComponent<PropsWithoutRef<EmptyStateProps> & RefAttributes<HTMLDivElement>>
>()
expectTypeOf<typeof Modal>().toEqualTypeOf<
  ForwardRefExoticComponent<
    PropsWithoutRef<ModalProps & { 'data-mol-id'?: string }> & RefAttributes<HTMLDivElement>
  >
>()
expectTypeOf<typeof FloatingInput>().toEqualTypeOf<
  ForwardRefExoticComponent<
    PropsWithoutRef<FloatingInputProps & Pick<TextFieldProps, 'onValueChange'>> &
      RefAttributes<HTMLInputElement>
  >
>()
expectTypeOf<typeof OptimisticToggleButton>().toEqualTypeOf<
  ForwardRefExoticComponent<
    PropsWithoutRef<OptimisticToggleButtonProps> & RefAttributes<HTMLButtonElement>
  >
>()
expectTypeOf<typeof Progress>().toEqualTypeOf<
  ForwardRefExoticComponent<PropsWithoutRef<ProgressProps> & RefAttributes<HTMLDivElement>>
>()
expectTypeOf<typeof Separator>().toEqualTypeOf<
  ForwardRefExoticComponent<PropsWithoutRef<SeparatorProps> & RefAttributes<HTMLDivElement>>
>()
expectTypeOf<typeof Skeleton>().toEqualTypeOf<
  ForwardRefExoticComponent<PropsWithoutRef<SkeletonProps> & RefAttributes<HTMLDivElement>>
>()
expectTypeOf<typeof SkeletonText>().toEqualTypeOf<
  ForwardRefExoticComponent<
    PropsWithoutRef<{ lines?: number; className?: string }> & RefAttributes<HTMLDivElement>
  >
>()
expectTypeOf<typeof SkeletonCircle>().toEqualTypeOf<
  ForwardRefExoticComponent<
    PropsWithoutRef<{ size?: number; className?: string }> & RefAttributes<HTMLDivElement>
  >
>()

// Verify ref target types and Card's explicit data-mol-id intersection.
expectTypeOf<ComponentProps<typeof Card>['data-mol-id']>().toEqualTypeOf<string | undefined>()
expectTypeOf<ComponentProps<typeof Card>['ref']>().toEqualTypeOf<Ref<HTMLDivElement> | undefined>()
expectTypeOf<ComponentProps<typeof CardTitle>['ref']>().toEqualTypeOf<
  Ref<HTMLHeadingElement> | undefined
>()
expectTypeOf<ComponentProps<typeof CardDescription>['ref']>().toEqualTypeOf<
  Ref<HTMLParagraphElement> | undefined
>()
expectTypeOf<ComponentProps<typeof Button>['ref']>().toEqualTypeOf<
  Ref<HTMLButtonElement> | undefined
>()
expectTypeOf<ComponentProps<typeof Input>['ref']>().toEqualTypeOf<
  Ref<HTMLInputElement> | undefined
>()
expectTypeOf(createRef<HTMLDivElement>()).toExtend<Ref<HTMLDivElement>>()
