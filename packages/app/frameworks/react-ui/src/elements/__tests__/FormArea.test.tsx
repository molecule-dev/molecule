// @vitest-environment jsdom
import { act, render, screen } from '@testing-library/react'
import { createRef } from 'react'
import { describe, expect, it, vi } from 'vitest'

import type { FormAreaHandle, FormEntries, FormSubmitMeta, KitEvent } from '@molecule/app-ui'

import { FormArea, Pressable, TextField } from '../index.js'

describe('FormArea (web)', () => {
  it('hands the caller the real form event, successful controls including the clicked submitter, and submit metadata', () => {
    const ref = createRef<FormAreaHandle>()
    const receive = vi.fn()
    const { container } = render(
      <FormArea
        as="form"
        ref={ref}
        method="post"
        autoComplete="off"
        onSubmit={(event: KitEvent, entries: FormEntries, meta?: FormSubmitMeta) => {
          event.preventDefault()
          receive(event.currentTarget, entries, meta)
        }}
      >
        <TextField as="input" name="person" defaultValue="Ann" />
        <TextField as="input" name="person" defaultValue="Bea" />
        <TextField as="input" name="skip" defaultValue="Cai" disabled />
        <input type="file" name="attachment" />
        <Pressable as="button" type="submit" name="button" value="submit">
          Save
        </Pressable>
        <Pressable as="button" type="submit" name="other" value="ignored">
          Other
        </Pressable>
      </FormArea>,
    )
    const form = container.querySelector('form')
    expect(ref.current).toBe(form)
    expect(form?.method).toBe('post')
    expect(form?.getAttribute('autocomplete')).toBe('off')
    act(() => screen.getByRole('button', { name: 'Save' }).click())
    expect(receive).toHaveBeenCalledExactlyOnceWith(
      form,
      [
        ['person', 'Ann'],
        ['person', 'Bea'],
        ['attachment', expect.any(File)],
        ['button', 'submit'],
      ],
      { submitter: { name: 'button', value: 'submit' } },
    )
  })

  it('falls back to FormData(form) and appends submitter name/value when 2-arg FormData throws', () => {
    const NativeFormData = globalThis.FormData
    class LegacyFormData extends NativeFormData {
      constructor(form?: HTMLFormElement, submitter?: HTMLElement | null) {
        if (submitter !== undefined) {
          throw new TypeError('submitter argument unsupported')
        }
        super(form)
      }
    }
    vi.stubGlobal('FormData', LegacyFormData)
    try {
      const receive = vi.fn()
      render(
        <FormArea
          as="form"
          onSubmit={(event: KitEvent, entries: FormEntries, meta?: FormSubmitMeta) => {
            event.preventDefault()
            receive(entries, meta)
          }}
        >
          <TextField as="input" name="title" defaultValue="Draft post" />
          <Pressable as="button" type="submit" name="intent" value="draft">
            Save draft
          </Pressable>
        </FormArea>,
      )
      act(() => screen.getByRole('button', { name: 'Save draft' }).click())
      expect(receive).toHaveBeenCalledExactlyOnceWith(
        [
          ['title', 'Draft post'],
          ['intent', 'draft'],
        ],
        { submitter: { name: 'intent', value: 'draft' } },
      )
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('validates requestSubmit and leaves reset to the browser', () => {
    const ref = createRef<FormAreaHandle>()
    const receive = vi.fn((event: KitEvent) => event.preventDefault())
    const { container } = render(
      <FormArea as="form" ref={ref} onSubmit={receive}>
        <TextField as="input" name="email" type="email" required />
        <Pressable as="button" type="reset">
          Reset
        </Pressable>
      </FormArea>,
    )
    const input = container.querySelector('input')
    if (!input) throw new Error('Expected the email input')
    act(() => ref.current?.requestSubmit())
    expect(receive).not.toHaveBeenCalled()
    input.value = 'person@example.com'
    act(() => ref.current?.requestSubmit())
    expect(receive).toHaveBeenCalledTimes(1)
    act(() => screen.getByRole('button', { name: 'Reset' }).click())
    expect(input.value).toBe('')
  })
})
