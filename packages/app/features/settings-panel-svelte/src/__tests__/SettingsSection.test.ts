// @vitest-environment jsdom

/**
 * Unit tests for `<SettingsSection>` — a port of
 * `@molecule/app-settings-panel-react/src/__tests__/SettingsSection.test.tsx`.
 *
 * @module
 */

import '@molecule/app-framework-conformance/ui/setup'
import { createRawSnippet, flushSync, mount, unmount } from 'svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { setClassMap, type UIClassMap } from '@molecule/app-ui'

import SettingsSection from '../SettingsSection.svelte'
import type { SettingsSectionProps } from '../types.js'
import { createPropBag } from './prop-bag.svelte.js'

/**
 * Build a stub UIClassMap that emits readable class tokens for card & toggle assertions.
 *
 * @returns A stub UIClassMap.
 */
function buildStubClassMap(): UIClassMap {
  const stringTokens: Record<string, string> = {
    sectionHeading: 'section-heading',
    textMuted: 'text-muted',
    flex1: 'tok-flex1',
    shrink0: 'tok-shrink0',
    cursorPointer: 'tok-cursor-pointer',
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

const mounted: Array<ReturnType<typeof mount>> = []

function mountSection(props: SettingsSectionProps): SettingsSectionProps {
  const target = document.createElement('div')
  document.body.appendChild(target)
  const bag = createPropBag(props)
  mounted.push(mount(SettingsSection, { target, props: bag }))
  flushSync()
  return bag
}

function paragraphSnippet(text: string) {
  return createRawSnippet(() => ({
    render: () => `<p>${text}</p>`,
  }))
}

beforeEach(() => {
  setClassMap(buildStubClassMap())
})

afterEach(async () => {
  for (const instance of mounted.splice(0)) await unmount(instance)
  document.body.innerHTML = ''
  vi.clearAllMocks()
})

describe('<SettingsSection>', () => {
  it('renders bordered rounded card framing by default and omits it for variant="plain"', () => {
    const bag = mountSection({
      title: 'Devices',
      dataMolId: 'devices',
      children: paragraphSnippet('Device list'),
    })

    const section = document.querySelector('[data-mol-id="devices"]')
    expect(section?.className).toContain('borderWidth(1)')
    expect(section?.className).toContain('borderColor("border")')
    expect(section?.className).toContain('cornerRadius("xl")')
    expect(section?.className).toContain('sp("p",4)')

    bag.variant = 'plain'
    flushSync()

    expect(section?.className).not.toContain('borderWidth(1)')
    expect(section?.className).not.toContain('cornerRadius("xl")')
  })

  it('toggles collapsed content and shows summary when collapsed (uncontrolled)', () => {
    const onOpenChange = vi.fn()
    mountSection({
      title: 'Devices',
      dataMolId: 'devices',
      collapsible: true,
      defaultOpen: false,
      onOpenChange,
      summary: '2 devices',
      children: paragraphSnippet('Device list body'),
    })

    const toggle = document.querySelector<HTMLButtonElement>('[data-mol-id="devices-toggle"]')!
    expect(toggle.textContent?.trim()).toBe('Devices')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(document.body.textContent).toContain('2 devices')
    const region = document.getElementById(toggle.getAttribute('aria-controls')!)
    expect(region?.style.display).toBe('none')

    toggle.click()
    flushSync()
    expect(onOpenChange).toHaveBeenCalledWith(true)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(document.body.textContent).not.toContain('2 devices')
    expect(region?.style.display).toBe('')
  })

  it('respects controlled open state and calls onOpenChange when toggled', () => {
    const onOpenChange = vi.fn()
    const bag = mountSection({
      title: 'Account',
      dataMolId: 'account',
      collapsible: true,
      open: false,
      onOpenChange,
      summary: 'Jane Doe',
      children: paragraphSnippet('Account fields'),
    })

    const toggle = document.querySelector<HTMLButtonElement>('[data-mol-id="account-toggle"]')!
    expect(toggle.textContent?.trim()).toBe('Account')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(document.body.textContent).toContain('Jane Doe')

    toggle.click()
    flushSync()
    expect(onOpenChange).toHaveBeenCalledWith(true)
    // Controlled open stays false until parent updates prop.
    expect(toggle.getAttribute('aria-expanded')).toBe('false')

    bag.open = true
    flushSync()
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(document.body.textContent).not.toContain('Jane Doe')
  })
})
