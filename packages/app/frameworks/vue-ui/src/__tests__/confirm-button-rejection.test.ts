// @vitest-environment jsdom
/// <reference types="node" />
/**
 * A ConfirmButton whose `onConfirm` rejects returns to idle so the user can
 * retry, and the rejection does not escape as an unhandled promise rejection
 * (the caller owns the error and shows its own message).
 *
 * Vue port of `@molecule/app-ui-react`'s `confirm-button-rejection` test,
 * rendered with real Vue.
 *
 * @module
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () => ({
    cn: (...cls: unknown[]) => cls.filter((c) => typeof c === 'string' && c.length > 0).join(' '),
    button: () => 'button',
    formError: 'form-error',
  }),
}))

vi.mock('@molecule/app-vue', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (key: string, _values: unknown, opts?: { defaultValue?: string }) =>
      opts?.defaultValue ?? key,
  }),
}))

import { createApp, h, nextTick } from 'vue'

const { ConfirmButton } = await import('../components/ConfirmButton.js')

afterEach(() => {
  document.body.innerHTML = ''
})

describe('ConfirmButton with a rejecting onConfirm', () => {
  it('returns to idle and leaves no unhandled rejection', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      const onConfirm = vi.fn().mockRejectedValue(new Error('network down'))
      const host = document.createElement('div')
      document.body.appendChild(host)
      const app = createApp({
        render: () => h(ConfirmButton, { label: 'Delete', onConfirm }),
      })
      app.mount(host)
      const element = host.querySelector('button')
      if (!(element instanceof HTMLButtonElement)) {
        throw new Error('ConfirmButton did not render a button')
      }
      element.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await nextTick()
      expect(element.getAttribute('data-state')).toBe('armed')
      element.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      // The click handler awaits `onConfirm`: a macrotask turn lets the
      // caught rejection's `finally` land and Vue re-render the idle state.
      await new Promise((resolve) => setTimeout(resolve, 0))
      // Node reports an unhandled rejection after the microtask queue drains.
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(onConfirm).toHaveBeenCalledTimes(1)
      expect(element.getAttribute('data-state')).toBe('idle')
      expect(element.disabled).toBe(false)
      expect(unhandled).toEqual([])
      expect(host.querySelector('[role="alert"]')?.textContent).toBe('network down')
      // Re-arming clears the previous failure alert.
      element.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await nextTick()
      expect(element.getAttribute('data-state')).toBe('armed')
      expect(host.querySelector('[role="alert"]')).toBeNull()
      app.unmount()
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('routes rejected confirmations to onError without rendering a duplicate inline alert', async () => {
    const err = new Error('Cannot delete while on loan')
    const onConfirm = vi.fn().mockRejectedValue(err)
    const onError = vi.fn()
    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp({
      render: () => h(ConfirmButton, { label: 'Delete', onConfirm, onError }),
    })
    app.mount(host)
    const button = host.querySelector('button') as HTMLButtonElement
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await nextTick()
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    await nextTick()
    expect(onError).toHaveBeenCalledExactlyOnceWith(err)
    expect(host.querySelector('[role="alert"]')).toBeNull()
    app.unmount()
  })

  it('falls back to ui.form.submitError when rejection has no message', async () => {
    const onConfirm = vi.fn().mockRejectedValue(new Error('   '))
    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp({
      render: () => h(ConfirmButton, { label: 'Delete', onConfirm }),
    })
    app.mount(host)
    const button = host.querySelector('button') as HTMLButtonElement
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await nextTick()
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    await nextTick()
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      'Unable to submit. Please try again.',
    )
    app.unmount()
  })

  it('updates aria-label across armed and pending states when aria-label is provided', async () => {
    let resolveConfirm!: () => void
    const onConfirm = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveConfirm = resolve
        }),
    )
    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp({
      render: () =>
        h(ConfirmButton, {
          label: 'Delete',
          confirmLabel: 'Confirm delete?',
          pendingLabel: 'Deleting…',
          'aria-label': 'Delete Hello World',
          onConfirm,
        }),
    })
    app.mount(host)
    const button = host.querySelector('button') as HTMLButtonElement
    expect(button.getAttribute('aria-label')).toBe('Delete Hello World')

    button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await nextTick()
    expect(button.getAttribute('data-state')).toBe('armed')
    expect(button.getAttribute('aria-label')).toBe('Confirm delete? — Delete Hello World')

    button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await nextTick()
    expect(button.getAttribute('data-state')).toBe('pending')
    expect(button.getAttribute('aria-label')).toBe('Deleting… — Delete Hello World')

    resolveConfirm()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await nextTick()
    expect(button.getAttribute('data-state')).toBe('idle')
    expect(button.getAttribute('aria-label')).toBe('Delete Hello World')
    app.unmount()
  })
})
