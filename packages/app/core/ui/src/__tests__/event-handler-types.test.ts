/**
 * The kits' handler types: an unannotated handler gets the kit event, and a handler written for the
 * event a kit passes is accepted. These are type assertions, checked by `npm run typecheck:tests`
 * (vitest runs them as no-ops). A Solid feature with `onChange={(event: Event) => …}` stopped
 * compiling when the handler types took `KitEvent` as a function parameter.
 */
import { describe, expect, expectTypeOf, it } from 'vitest'

import type { FormAreaProps, FormEntries, FormSubmitMeta, FormSubmitter } from '../elements.js'
import type { KitFieldChangeEvent } from '../field-change.js'
import type {
  ChangeEventHandler,
  FocusEventHandler,
  FormEventHandler,
  FormProps,
  InputProps,
  KeyboardEventHandler,
  KitEvent,
  KitFocusEvent,
  KitKeyboardEvent,
  KitMouseEvent,
  MouseEventHandler,
  SelectProps,
  TextareaProps,
} from '../types.js'

describe('kit event handler types', () => {
  it('gives each editable field a string-valued target and keeps its value callback', () => {
    expectTypeOf<NonNullable<InputProps['onChange']>>()
      .parameter(0)
      .toEqualTypeOf<KitFieldChangeEvent>()
    expectTypeOf<NonNullable<TextareaProps['onChange']>>()
      .parameter(0)
      .toEqualTypeOf<KitFieldChangeEvent>()
    expectTypeOf<NonNullable<SelectProps<number>['onChange']>>()
      .parameter(0)
      .toEqualTypeOf<KitFieldChangeEvent>()
    expectTypeOf<KitFieldChangeEvent['target']['value']>().toEqualTypeOf<string>()
    expectTypeOf<KitFieldChangeEvent['currentTarget']['value']>().toEqualTypeOf<string>()
    expectTypeOf<NonNullable<SelectProps<number>['onValueChange']>>().toEqualTypeOf<
      (value: number) => void
    >()
    expectTypeOf<ChangeEventHandler>().toExtend<NonNullable<InputProps['onChange']>>()
    expectTypeOf<KitEvent>().not.toExtend<KitFieldChangeEvent>()
  })

  it('gives an unannotated handler the kit event', () => {
    const onChange: ChangeEventHandler = (event) => {
      expectTypeOf(event).toEqualTypeOf<KitEvent>()
    }
    const onClick: MouseEventHandler = (event) => {
      expectTypeOf(event).toEqualTypeOf<KitMouseEvent>()
    }
    const onKeyDown: KeyboardEventHandler = (event) => {
      expectTypeOf(event).toEqualTypeOf<KitKeyboardEvent>()
    }
    const onFocus: FocusEventHandler = (event) => {
      expectTypeOf(event).toEqualTypeOf<KitFocusEvent>()
    }
    expect(
      [onChange, onClick, onKeyDown, onFocus].every((handler) => typeof handler === 'function'),
    ).toBe(true)
  })

  it('accepts a handler written for the DOM event the Vue, Solid, Svelte and Angular kits pass', () => {
    expectTypeOf<(event: Event) => void>().toExtend<ChangeEventHandler>()
    expectTypeOf<(event: Event) => void>().toExtend<FormEventHandler>()
    expectTypeOf<(event: MouseEvent) => void>().toExtend<MouseEventHandler>()
    expectTypeOf<(event: KeyboardEvent) => void>().toExtend<KeyboardEventHandler>()
    expectTypeOf<(event: FocusEvent) => void>().toExtend<FocusEventHandler>()
  })

  it('rejects a handler written for a different kind of event', () => {
    expectTypeOf<(event: KeyboardEvent) => void>().not.toExtend<MouseEventHandler>()
    expectTypeOf<(event: MouseEvent) => void>().not.toExtend<KeyboardEventHandler>()
    expectTypeOf<(event: { value: string }) => void>().not.toExtend<ChangeEventHandler>()
  })

  it('keeps FormProps.onFormSubmit and FormAreaProps.onSubmit backward-compatible with optional submit metadata', () => {
    expectTypeOf<(data: Record<string, unknown>) => void>().toExtend<
      NonNullable<FormProps['onFormSubmit']>
    >()
    expectTypeOf<
      (data: Record<string, unknown>, meta?: FormSubmitMeta) => Promise<void>
    >().toExtend<NonNullable<FormProps['onFormSubmit']>>()
    expectTypeOf<NonNullable<FormProps['onFormSubmit']>>().toExtend<
      (data: Record<string, unknown>) => void | Promise<void>
    >()
    expectTypeOf<(event: KitEvent, entries: FormEntries) => void>().toExtend<
      NonNullable<FormAreaProps['onSubmit']>
    >()
    expectTypeOf<(event: KitEvent, entries: FormEntries, meta?: FormSubmitMeta) => void>().toExtend<
      NonNullable<FormAreaProps['onSubmit']>
    >()
    expectTypeOf<FormSubmitMeta['submitter']>().toEqualTypeOf<FormSubmitter | undefined>()
  })
})
