// @vitest-environment jsdom

/**
 * Unit tests for the Solid `SettingsSection` — a port of
 * `@molecule/app-settings-panel-react/src/__tests__/SettingsSection.test.tsx`.
 *
 * @module
 */

import { createSignal, type JSX } from 'solid-js'
import { render } from 'solid-js/web'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { setClassMap, type UIClassMap } from '@molecule/app-ui'

import { SettingsSection } from '../SettingsSection.jsx'

vi.mock('@molecule/app-icons', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getIcon: () => ({ viewBox: '0 0 20 20', fill: 'currentColor', paths: [{ d: 'M0 0h20v20H0z' }] }),
}))

/**
 * Build a stub UIClassMap that emits readable class tokens for card & toggle assertions.
 *
 * @returns A stub UIClassMap.
 */
function buildStubClassMap(): UIClassMap {
  const stringTokens: Record<string, string> = {
    sectionHeading: 'stub-section-heading',
    textMuted: 'stub-text-muted',
    flex1: 'stub-flex1',
    shrink0: 'stub-shrink0',
    cursorPointer: 'stub-cursor-pointer',
  }
  const handler: ProxyHandler<Record<string, unknown>> = {
    get(_target, prop): unknown {
      if (prop === 'cn') {
        return (...classes: unknown[]) =>
          classes.filter((c) => typeof c === 'string' && c.length > 0).join(' ')
      }
      if (prop === 'when') {
        return () => new Proxy({}, { get: () => () => 'when-token' })
      }
      const key = String(prop)
      if (key in stringTokens) return stringTokens[key]
      return (...args: unknown[]) => `${key}(${args.map((a) => JSON.stringify(a)).join(',')})`
    },
  }
  return new Proxy({}, handler) as unknown as UIClassMap
}

const disposers: Array<() => void> = []

/** Mounts a Solid component into a fresh container and registers cleanup. */
function mount(view: () => JSX.Element): HTMLElement {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const dispose = render(view, container)
  disposers.push(() => {
    dispose()
    container.remove()
  })
  return container
}

beforeEach(() => {
  setClassMap(buildStubClassMap())
})

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  vi.clearAllMocks()
})

describe('<SettingsSection>', () => {
  it('renders bordered rounded card framing by default and omits it for variant="plain"', () => {
    const [variant, setVariant] = createSignal<'card' | 'plain' | undefined>(undefined)
    mount(() => (
      <SettingsSection title="Devices" dataMolId="devices" variant={variant()}>
        <p>Device list</p>
      </SettingsSection>
    ))

    const section = document.querySelector('[data-mol-id="devices"]')
    expect(section?.className).toContain('borderWidth(1)')
    expect(section?.className).toContain('borderColor("border")')
    expect(section?.className).toContain('cornerRadius("xl")')
    expect(section?.className).toContain('sp("p",4)')

    setVariant('plain')

    expect(section?.className).not.toContain('borderWidth(1)')
    expect(section?.className).not.toContain('cornerRadius("xl")')
  })

  it('toggles collapsed content and shows summary when collapsed (uncontrolled)', () => {
    const onOpenChange = vi.fn()
    mount(() => (
      <SettingsSection
        title="Devices"
        dataMolId="devices"
        collapsible
        defaultOpen={false}
        onOpenChange={onOpenChange}
        summary="2 devices"
      >
        <p>Device list body</p>
      </SettingsSection>
    ))

    const toggle = document.querySelector(
      'button[data-mol-id="devices-toggle"]',
    ) as HTMLButtonElement
    expect(toggle).toBeTruthy()
    expect(toggle.textContent?.trim()).toBe('Devices')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(document.body.textContent).toContain('2 devices')
    const region = document.getElementById(toggle.getAttribute('aria-controls')!)
    expect(region?.style.display).toBe('none')

    toggle.click()
    expect(onOpenChange).toHaveBeenCalledWith(true)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(document.body.textContent).not.toContain('2 devices')
    expect(region?.style.display).toBe('')
  })

  it('respects controlled open state and calls onOpenChange when toggled', () => {
    const onOpenChange = vi.fn()
    const [open, setOpen] = createSignal(false)
    mount(() => (
      <SettingsSection
        title="Account"
        dataMolId="account"
        collapsible
        open={open()}
        onOpenChange={onOpenChange}
        summary="Jane Doe"
      >
        <p>Account fields</p>
      </SettingsSection>
    ))

    const toggle = document.querySelector(
      'button[data-mol-id="account-toggle"]',
    ) as HTMLButtonElement
    expect(toggle).toBeTruthy()
    expect(toggle.textContent?.trim()).toBe('Account')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(document.body.textContent).toContain('Jane Doe')

    toggle.click()
    expect(onOpenChange).toHaveBeenCalledWith(true)
    // Controlled open stays false until parent updates prop.
    expect(toggle.getAttribute('aria-expanded')).toBe('false')

    setOpen(true)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(document.body.textContent).not.toContain('Jane Doe')
  })
})
