// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createEchoClassMap, setClassMap } from '@molecule/app-ui'

import { Button } from '../components/Button.js'
import { Form } from '../components/Form.js'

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
