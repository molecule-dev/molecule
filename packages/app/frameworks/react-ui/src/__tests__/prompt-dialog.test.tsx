// @vitest-environment jsdom
/**
 * Render/behavior tests for PromptDialog: seeding + typing, cancel, submit
 * passing the entered value and closing on resolve (and accepting the next
 * submit when the parent keeps it open), and STAYING OPEN on a rejection (the
 * documented contract — the caller renders the error).
 *
 * @module
 */
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { PromptDialog } from '../components/PromptDialog.js'

// PromptDialog renders the kit's Input, which also reads `fieldLayout` from this module, so the
// actual module stays and only the ClassMap is replaced.
vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () => {
    const CALLABLE = new Set([
      'modal',
      'stack',
      'flex',
      'sp',
      'textSize',
      'fontWeight',
      'input',
      'button',
    ])
    const handler: ProxyHandler<Record<string, unknown>> = {
      get(_t, prop) {
        if (prop === 'cn') {
          return (...cls: unknown[]) =>
            cls
              .flat(Infinity)
              .filter((c) => typeof c === 'string' && c.length > 0)
              .join(' ')
        }
        if (typeof prop === 'string' && CALLABLE.has(prop)) {
          return () => prop
        }
        return String(prop)
      },
    }
    return new Proxy({}, handler)
  },
}))

vi.mock('@molecule/app-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (_key: string, _values: unknown, opts?: { defaultValue?: string }) =>
      opts?.defaultValue ?? _key,
  }),
}))

vi.mock('@molecule/app-i18n', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  t: (_key: string, _values?: unknown, opts?: { defaultValue?: string }) =>
    opts?.defaultValue ?? _key,
}))

vi.mock('@molecule/app-icons', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getIcon: () => ({ viewBox: '0 0 20 20', paths: [{ d: 'M0 0h20v20H0z' }] }),
}))

afterEach(cleanup)

function renderDialog(
  overrides: {
    onSubmit?: (value: string) => void | Promise<void>
    onClose?: () => void
    initialValue?: string
  } = {},
) {
  const onClose = overrides.onClose ?? vi.fn()
  const onSubmit = overrides.onSubmit ?? vi.fn()
  const utils = render(
    <PromptDialog
      open
      onClose={onClose}
      title="Rename board"
      placeholder="Board name"
      initialValue={overrides.initialValue ?? 'Sprint 4'}
      onSubmit={onSubmit}
      inputMolId="prompt-input"
      confirmMolId="prompt-confirm"
      cancelMolId="prompt-cancel"
    />,
  )
  return { onClose, onSubmit, ...utils }
}

describe('PromptDialog', () => {
  it('renders composed children and merges custom classes', () => {
    const view = render(
      <PromptDialog open title="Rename" onClose={() => {}} onSubmit={() => {}} className="custom">
        <small>Enter a short name.</small>
      </PromptDialog>,
    )
    const dialog = view.getByRole('dialog')
    expect(dialog.classList.value).toBe('modal custom')
    expect(dialog.contains(view.getByText('Enter a short name.'))).toBe(true)
  })

  it('seeds the input from initialValue and accepts edits', () => {
    const { getByLabelText } = renderDialog()
    const input = getByLabelText('Rename board', { selector: 'input' }) as HTMLInputElement
    expect(input.value).toBe('Sprint 4')
    fireEvent.change(input, { target: { value: 'Sprint 5' } })
    expect(input.value).toBe('Sprint 5')
  })

  it('focuses the input when it opens', () => {
    const { getByLabelText } = renderDialog()
    expect(document.activeElement).toBe(getByLabelText('Rename board', { selector: 'input' }))
  })

  it('cancel closes without calling onSubmit', () => {
    const d = renderDialog()
    fireEvent.click(d.getByText('Cancel'))
    expect(d.onSubmit).not.toHaveBeenCalled()
    expect(d.onClose).toHaveBeenCalledTimes(1)
  })

  it('submit passes the entered value and closes on resolve', async () => {
    const d = renderDialog({ onSubmit: vi.fn().mockResolvedValue(undefined) })
    fireEvent.change(d.getByLabelText('Rename board', { selector: 'input' }), {
      target: { value: 'Sprint 5' },
    })
    fireEvent.click(d.getByText('Confirm'))
    await waitFor(() => expect(d.onSubmit).toHaveBeenCalledWith('Sprint 5'))
    await waitFor(() => expect(d.onClose).toHaveBeenCalledTimes(1))
  })

  it('re-enables the form after a resolved submit when the parent keeps it open', async () => {
    // A multi-stage flow advances its stage in onClose and leaves `open` true;
    // the dialog must accept the next submit instead of staying disabled.
    const d = renderDialog({ onSubmit: vi.fn().mockResolvedValue(undefined) })
    fireEvent.click(d.getByText('Confirm'))
    await waitFor(() => expect(d.onClose).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(
        (d.getByLabelText('Rename board', { selector: 'input' }) as HTMLInputElement).disabled,
      ).toBe(false),
    )
    expect((d.getByText('Confirm') as HTMLButtonElement).disabled).toBe(false)
  })

  it('stays open with the value intact when onSubmit rejects', async () => {
    const d = renderDialog({ onSubmit: vi.fn().mockRejectedValue(new Error('taken')) })
    fireEvent.change(d.getByLabelText('Rename board', { selector: 'input' }), {
      target: { value: 'Dup' },
    })
    fireEvent.click(d.getByText('Confirm'))
    await waitFor(() => expect(d.onSubmit).toHaveBeenCalled())
    expect(d.onClose).not.toHaveBeenCalled()
    // Pending state cleared — the confirm control is enabled again.
    await waitFor(() => expect((d.getByText('Confirm') as HTMLButtonElement).disabled).toBe(false))
    expect(
      (d.getByLabelText('Rename board', { selector: 'input' }) as HTMLInputElement).value,
    ).toBe('Dup')
  })

  it('allows a retry after an onSubmit handler throws synchronously', async () => {
    const onSubmit = vi.fn().mockImplementationOnce(() => {
      throw new Error('unavailable')
    })
    const d = renderDialog({ onSubmit })
    const confirm = d.getByRole<HTMLButtonElement>('button', { name: 'Confirm' })
    fireEvent.click(confirm)
    expect(d.onClose).not.toHaveBeenCalled()
    expect(confirm.disabled).toBe(false)
    fireEvent.click(confirm)
    await waitFor(() => expect(d.onClose).toHaveBeenCalledOnce())
    expect(onSubmit.mock.calls).toEqual([['Sprint 4'], ['Sprint 4']])
  })
})
