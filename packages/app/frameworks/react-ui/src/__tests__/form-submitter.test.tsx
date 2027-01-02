// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createEchoClassMap, setClassMap } from '@molecule/app-ui'

import { Button } from '../components/Button.js'
import { Form } from '../components/Form.js'

vi.mock('@molecule/app-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (_key: string, _values: unknown, opts?: { defaultValue?: string }) =>
      opts?.defaultValue ?? _key,
  }),
}))

beforeEach(() => {
  setClassMap(createEchoClassMap())
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('Form multi-submitter support', () => {
  it('includes the clicked submit button in FormData and passes meta.submitter to onFormSubmit', async () => {
    const onFormSubmit = vi.fn()
    render(
      <Form onFormSubmit={onFormSubmit}>
        <input name="title" defaultValue="My Post" />
        <Button type="submit" name="intent" value="draft">
          Save Draft
        </Button>
        <Button type="submit" name="intent" value="publish">
          Publish
        </Button>
      </Form>,
    )

    await act(async () => {
      screen.getByRole('button', { name: 'Save Draft' }).click()
    })
    expect(onFormSubmit).toHaveBeenNthCalledWith(
      1,
      { title: 'My Post', intent: 'draft' },
      { submitter: { name: 'intent', value: 'draft' } },
    )

    await act(async () => {
      screen.getByRole('button', { name: 'Publish' }).click()
    })
    expect(onFormSubmit).toHaveBeenNthCalledWith(
      2,
      { title: 'My Post', intent: 'publish' },
      { submitter: { name: 'intent', value: 'publish' } },
    )

    cleanup()

    // Pending submit disables fieldset, preserves draft on rejection, and clears alert on retry.
    let rejectFirst!: (err: Error) => void
    let resolveSecond!: () => void
    const pendingSubmit = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((_res, rej) => {
            rejectFirst = rej
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>((res) => {
            resolveSecond = res
          }),
      )

    const { container: pendingContainer } = render(
      <Form noValidate onFormSubmit={pendingSubmit}>
        <input name="title" defaultValue="Draft note" />
        <Button type="submit" name="intent" value="publish">
          Publish
        </Button>
      </Form>,
    )

    const input = pendingContainer.querySelector('input[name="title"]') as HTMLInputElement
    const fieldset = pendingContainer.querySelector('fieldset') as HTMLFieldSetElement
    const publish = screen.getByRole('button', { name: 'Publish' }) as HTMLButtonElement

    fireEvent.click(publish)
    await waitFor(() => expect(fieldset.disabled).toBe(true))

    await act(async () => {
      rejectFirst(new Error('Network offline'))
    })
    await waitFor(() => expect(fieldset.disabled).toBe(false))
    expect(screen.getByRole('alert').textContent).toContain('Network offline')
    expect(input.value).toBe('Draft note')

    fireEvent.click(publish)
    await waitFor(() => expect(fieldset.disabled).toBe(true))
    await act(async () => {
      resolveSecond()
    })
    await waitFor(() => expect(fieldset.disabled).toBe(false))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(pendingSubmit).toHaveBeenCalledTimes(2)

    cleanup()

    // submitting={true} disables descendant buttons through fragments while first-legend buttons stay enabled.
    const onDraft = vi.fn()
    const onLegend = vi.fn()
    const { container: legendContainer } = render(
      <Form submitting={true}>
        <legend>
          <Button type="button" onClick={onLegend}>
            Legend Action
          </Button>
        </legend>
        <>
          <div className="actions">
            <Button type="button" onClick={onDraft}>
              Save Draft
            </Button>
          </div>
        </>
      </Form>,
    )

    const legendFieldset = legendContainer.querySelector('fieldset') as HTMLFieldSetElement
    expect(legendFieldset.disabled).toBe(true)
    const draftButton = screen.getByRole('button', { name: 'Save Draft' }) as HTMLButtonElement
    const legendButton = screen.getByRole('button', { name: 'Legend Action' }) as HTMLButtonElement
    expect(draftButton.matches(':disabled')).toBe(true)
    expect(legendButton.matches(':disabled')).toBe(false)
  })

  it('omits meta when the form is submitted without a submitter', async () => {
    const onFormSubmit = vi.fn()
    const { container } = render(
      <Form onFormSubmit={onFormSubmit}>
        <input name="title" defaultValue="Direct Submit" />
        <Button type="submit" name="intent" value="publish">
          Publish
        </Button>
      </Form>,
    )

    await act(async () => {
      fireEvent.submit(container.querySelector('form')!)
    })
    expect(onFormSubmit).toHaveBeenCalledExactlyOnceWith({ title: 'Direct Submit' })
  })
})
