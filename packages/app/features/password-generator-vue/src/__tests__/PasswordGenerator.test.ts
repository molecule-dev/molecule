// @vitest-environment jsdom
/**
 * Unit tests for the Vue `PasswordGenerator` — a port of
 * `@molecule/app-password-generator-react/src/__tests__/PasswordGenerator.test.tsx`:
 * the same behavioral assertions, rendered with Vue in jsdom and asserted on
 * the DOM the component produces. Mocks `@molecule/app-ui` + `@molecule/app-vue`
 * so tests don't need a fully-bonded app, and mocks `@molecule/app-clipboard`
 * so we can assert copy semantics deterministically.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () => ({
    cn: (...args: unknown[]) => args.flat().filter(Boolean).join(' '),
    flex: () => 'flex',
    flex1: 'flex1',
    stack: () => 'stack',
    textSize: () => 'text',
    fontWeight: () => 'fw',
    input: () => 'input',
    button: () => 'btn',
  }),
}))

vi.mock('@molecule/app-vue', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (_key: string, _values?: Record<string, unknown>, opts?: { defaultValue?: string }) =>
      opts?.defaultValue ?? _key,
  }),
}))

vi.mock('@molecule/app-clipboard', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  copyTextWithFallback: vi.fn(async () => true),
}))

// A plain button carrying its `data-mol-id` (through attribute fallthrough),
// the same observable contract the React tests' Button mock has.
vi.mock('@molecule/app-ui-vue', async (importOriginal) => {
  const { defineComponent, h } = await import('vue')
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    Button: defineComponent({
      name: 'Button',
      props: {
        variant: String,
        size: String,
        onClick: { type: Function, default: undefined },
      },
      setup(props, { slots }) {
        return () =>
          h('button', { type: 'button', onClick: props.onClick }, slots.default?.() as never)
      },
    }),
  }
})

import { createApp, defineComponent, h, nextTick, shallowRef, type VNodeChild } from 'vue'

import { copyTextWithFallback } from '@molecule/app-clipboard'

import { PasswordGenerator } from '../PasswordGenerator.js'

const copyTextWithFallbackMock = vi.mocked(copyTextWithFallback)

/** A mounted generator: its host element, a prop updater and a teardown. */
interface Mounted {
  /** The host element the generator rendered into. */
  host: HTMLElement
  /** Sets these props on the live instance (React's `rerender` with new props). */
  setProps(next: Record<string, unknown>): Promise<void>
  /** Unmounts the app and removes the host. */
  unmount(): void
}

const mounted: Mounted[] = []

/**
 * Mounts a {@link PasswordGenerator} with these props.
 *
 * @param props - The component props.
 * @param slots - Optional Vue slots map.
 * @returns The mounted case.
 */
function mount(
  props: Record<string, unknown> = {},
  slots?: Record<string, () => VNodeChild[]>,
): Mounted {
  const host = document.createElement('div')
  document.body.appendChild(host)
  // A new props object per render, so a changed value reaches the instance the
  // way a parent's re-render hands React new props.
  const state = shallowRef<Record<string, unknown>>({ ...props })
  const app = createApp(
    defineComponent({ render: () => h(PasswordGenerator, { ...state.value }, slots) }),
  )
  app.mount(host)
  const entry: Mounted = {
    host,
    setProps: async (next) => {
      state.value = { ...state.value, ...next }
      await nextTick()
    },
    unmount: () => {
      app.unmount()
      host.remove()
    },
  }
  mounted.push(entry)
  return entry
}

afterEach(() => {
  for (const entry of mounted.splice(0)) entry.unmount()
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

beforeEach(() => {
  copyTextWithFallbackMock.mockReset()
  copyTextWithFallbackMock.mockResolvedValue(true)
})

/**
 * The read-only password readout.
 * @returns The readout element.
 */
function readout(): HTMLInputElement {
  return document.querySelector('[data-mol-id="password-readout"]') as HTMLInputElement
}

/**
 * The regenerate button.
 * @returns The regenerate button.
 */
function regenerateBtn(): HTMLButtonElement {
  return document.querySelector('[data-mol-id="password-regenerate"]') as HTMLButtonElement
}

/**
 * The copy button.
 * @returns The copy button.
 */
function copyBtn(): HTMLButtonElement {
  return document.querySelector('[data-mol-id="password-copy"]') as HTMLButtonElement
}

/**
 * The length range slider.
 * @returns The slider element.
 */
function lengthSlider(): HTMLInputElement {
  return document.querySelector('[data-mol-id="password-length"]') as HTMLInputElement
}

/**
 * The checkbox of one charset toggle row.
 *
 * @param key - The toggle's charset key.
 * @returns The checkbox element.
 */
function toggle(key: string): HTMLInputElement {
  const wrapper = document.querySelector(
    `[data-mol-id="password-toggle-${key}"]`,
  ) as HTMLLabelElement
  return wrapper.querySelector('input[type="checkbox"]') as HTMLInputElement
}

/**
 * Writes a range/checkbox-style value and dispatches the `input` event Vue
 * listens on (the same event a browser fires when a range moves).
 *
 * @param element - The input element.
 * @param value - The new value.
 */
function fireInput(element: HTMLInputElement, value: string): void {
  element.value = value
  element.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('PasswordGenerator', () => {
  describe('rendering', () => {
    it('mounts with a generated password of defaultLength', () => {
      mount({ defaultLength: 20 })
      expect(readout()).not.toBeNull()
      expect(readout().value).toHaveLength(20)
    })

    it('renders all six charset toggles', () => {
      mount()
      for (const k of ['uppercase', 'lowercase', 'digits', 'symbols', 'noSimilar', 'noAmbiguous']) {
        expect(toggle(k)).not.toBeNull()
      }
    })

    it('does not render the pick button when onPick is omitted', () => {
      mount()
      expect(document.querySelector('[data-mol-id="password-pick"]')).toBeNull()
    })

    it('renders the pick button when onPick is supplied', () => {
      mount({ onPick: () => undefined })
      expect(document.querySelector('[data-mol-id="password-pick"]')).not.toBeNull()
    })

    it('forwards dataMolId to the root element', () => {
      const { host } = mount({ dataMolId: 'signup-pwgen' })
      const root = host.querySelector('[data-mol-component="password-generator"]')
      expect(root?.getAttribute('data-mol-id')).toBe('signup-pwgen')
    })

    it('renders children and merges className onto the root element', () => {
      const { host } = mount(
        { className: 'custom-pwgen' },
        {
          default: () => [h('div', { 'data-mol-id': 'password-strength' }, 'Strong')],
        },
      )
      const root = host.querySelector('[data-mol-component="password-generator"]') as HTMLElement
      expect(root.className).toContain('custom-pwgen')
      expect(root.querySelector('[data-mol-id="password-strength"]')?.textContent).toBe('Strong')
    })
  })

  describe('regenerate', () => {
    it('produces a different password on click', async () => {
      mount({ defaultLength: 32 })
      const before = readout().value
      regenerateBtn().click()
      await nextTick()
      const after = readout().value
      expect(after).not.toBe(before)
      expect(after).toHaveLength(32)
    })
  })

  describe('length slider', () => {
    it('produces a password of the new length when the slider moves', async () => {
      mount({ defaultLength: 20 })
      fireInput(lengthSlider(), '40')
      await nextTick()
      expect(readout().value).toHaveLength(40)
    })

    it('clamps slider input below 8 up to 8', async () => {
      mount({ defaultLength: 20 })
      fireInput(lengthSlider(), '4')
      await nextTick()
      expect(readout().value).toHaveLength(8)
    })
  })

  describe('charset toggles', () => {
    it('regenerates with the new policy when noSimilar is enabled', async () => {
      mount({ defaultLength: 64 })
      toggle('noSimilar').click()
      await nextTick()
      const pw = readout().value
      for (const c of '0Oo1lI') {
        expect(pw).not.toContain(c)
      }
    })

    it('honors noAmbiguous — none of " \' \\" ` ~ appear', async () => {
      mount({ defaultLength: 64 })
      toggle('noAmbiguous').click()
      await nextTick()
      const pw = readout().value
      for (const c of [' ', "'", '"', '`', '~']) {
        expect(pw).not.toContain(c)
      }
    })

    it('produces only digits when only digits is enabled', async () => {
      mount({ defaultLength: 32 })
      toggle('uppercase').click()
      toggle('lowercase').click()
      toggle('symbols').click()
      await nextTick()
      // Only `digits` is on now.
      expect(readout().value).toMatch(/^[0-9]+$/)
    })
  })

  describe('clipboard', () => {
    it('copies the displayed password when the copy button is clicked', async () => {
      mount({ defaultLength: 20 })
      const value = readout().value
      copyBtn().click()
      expect(copyTextWithFallbackMock).toHaveBeenCalledTimes(1)
      expect(copyTextWithFallbackMock).toHaveBeenCalledWith(value)
      await vi.waitFor(() => expect(copyBtn().textContent).toBe('Copied!'))
    })

    it('autoCopy fires the copy on every regenerate', async () => {
      mount({ defaultLength: 20, autoCopy: true })
      // Mount triggers the initial regenerate — that hit shouldn't be
      // double-counted, so capture and reset before user-driven regenerate.
      copyTextWithFallbackMock.mockClear()
      regenerateBtn().click()
      await nextTick()
      expect(copyTextWithFallbackMock).toHaveBeenCalledTimes(1)
      expect(copyTextWithFallbackMock).toHaveBeenCalledWith(readout().value)
    })

    it('does NOT autoCopy when the prop is omitted', async () => {
      mount({ defaultLength: 20 })
      copyTextWithFallbackMock.mockClear()
      regenerateBtn().click()
      await nextTick()
      expect(copyTextWithFallbackMock).not.toHaveBeenCalled()
    })

    it('leaves the copied state off when the copy reports failure', async () => {
      copyTextWithFallbackMock.mockResolvedValue(false)
      mount({ defaultLength: 20 })
      const value = readout().value
      copyBtn().click()
      expect(copyTextWithFallbackMock).toHaveBeenCalledWith(value)
      await nextTick()
      expect(copyBtn().textContent).toBe('Copy')
    })
  })

  describe('onPick', () => {
    it('fires onPick with the current password when the pick button is clicked', () => {
      const onPick = vi.fn()
      mount({ defaultLength: 24, onPick })
      const expected = readout().value
      const pickButton = document.querySelector(
        '[data-mol-id="password-pick"]',
      ) as HTMLButtonElement
      pickButton.click()
      expect(onPick).toHaveBeenCalledTimes(1)
      expect(onPick).toHaveBeenCalledWith(expected)
    })
  })

  describe('policy regeneration', () => {
    it('regenerates the readout when the length slider changes', async () => {
      mount({ defaultLength: 20 })
      fireInput(lengthSlider(), '40')
      await nextTick()
      expect(readout().value).toHaveLength(40)
    })

    it('copies the mount-time password once with autoCopy', async () => {
      mount({ defaultLength: 20, autoCopy: true })
      await nextTick()
      expect(copyTextWithFallbackMock).toHaveBeenCalledTimes(1)
      expect(copyTextWithFallbackMock).toHaveBeenCalledWith(readout().value)
    })

    it('copies nothing on mount without autoCopy', async () => {
      mount({ defaultLength: 20 })
      await nextTick()
      expect(copyTextWithFallbackMock).not.toHaveBeenCalled()
    })

    it('autoCopy copies the password a slider change produced', async () => {
      mount({ defaultLength: 20, autoCopy: true })
      fireInput(lengthSlider(), '30')
      await nextTick()
      expect(readout().value).toHaveLength(30)
      expect(copyTextWithFallbackMock).toHaveBeenCalledTimes(2)
      expect(copyTextWithFallbackMock).toHaveBeenLastCalledWith(readout().value)
    })

    it('autoCopy copies the password a charset toggle produced', async () => {
      mount({ defaultLength: 64, autoCopy: true })
      toggle('noSimilar').click()
      await nextTick()
      const pw = readout().value
      expect(copyTextWithFallbackMock).toHaveBeenCalledTimes(2)
      expect(copyTextWithFallbackMock).toHaveBeenLastCalledWith(pw)
      for (const c of '0Oo1lI') expect(pw).not.toContain(c)
    })

    it('regenerates and copies when autoCopy turns on', async () => {
      const view = mount({ defaultLength: 64 })
      const before = readout().value
      await view.setProps({ autoCopy: true })
      expect(readout().value).not.toBe(before)
      expect(copyTextWithFallbackMock).toHaveBeenCalledTimes(1)
      expect(copyTextWithFallbackMock).toHaveBeenCalledWith(readout().value)
    })

    it('regenerates without copying when autoCopy turns off', async () => {
      const view = mount({ defaultLength: 64, autoCopy: true })
      const before = readout().value
      await view.setProps({ autoCopy: false })
      expect(readout().value).not.toBe(before)
      expect(copyTextWithFallbackMock).toHaveBeenCalledTimes(1)
      expect(copyTextWithFallbackMock).toHaveBeenCalledWith(before)
    })

    it('keeps the password across a re-render that changes no policy', async () => {
      const view = mount({ defaultLength: 64, autoCopy: true })
      const before = readout().value
      await view.setProps({ autoCopy: true, ariaLabel: 'Generator' })
      expect(readout().value).toBe(before)
      expect(copyTextWithFallbackMock).toHaveBeenCalledTimes(1)
    })

    it('keeps the readout in sync when the charset toggles without autoCopy', async () => {
      mount({ defaultLength: 64 })
      toggle('uppercase').click()
      toggle('lowercase').click()
      toggle('symbols').click()
      await nextTick()
      expect(readout().value).toMatch(/^[0-9]+$/)
      expect(copyTextWithFallbackMock).not.toHaveBeenCalled()
    })
  })
})
