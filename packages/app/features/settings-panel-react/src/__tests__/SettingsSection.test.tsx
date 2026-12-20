// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { setClassMap, type UIClassMap } from '@molecule/app-ui'

import { SettingsSection } from '../SettingsSection.js'

/**
 * Build a stub UIClassMap that emits readable class tokens for card & toggle assertions.
 *
 * @returns A stub UIClassMap.
 */
function buildStubClassMap(): UIClassMap {
  const stringTokens: Record<string, string> = {
    sectionHeading: 'section-heading',
    textMuted: 'text-muted',
    flex1: 'cm-flex1',
    shrink0: 'cm-shrink0',
    cursorPointer: 'cm-cursor-pointer',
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

beforeEach(() => {
  setClassMap(buildStubClassMap())
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('<SettingsSection>', () => {
  it('renders bordered rounded card framing by default and omits it for variant="plain"', () => {
    const { rerender } = render(
      <SettingsSection title="Devices" dataMolId="devices">
        <p>Device list</p>
      </SettingsSection>,
    )

    const section = document.querySelector('[data-mol-id="devices"]')
    expect(section?.className).toContain('borderWidth(1)')
    expect(section?.className).toContain('borderColor("border")')
    expect(section?.className).toContain('cornerRadius("xl")')
    expect(section?.className).toContain('sp("p",4)')

    rerender(
      <SettingsSection title="Devices" dataMolId="devices" variant="plain">
        <p>Device list</p>
      </SettingsSection>,
    )

    expect(section?.className).not.toContain('borderWidth(1)')
    expect(section?.className).not.toContain('cornerRadius("xl")')
  })

  it('toggles collapsed content and shows summary when collapsed (uncontrolled)', () => {
    const onOpenChange = vi.fn()
    render(
      <SettingsSection
        title="Devices"
        dataMolId="devices"
        collapsible
        defaultOpen={false}
        onOpenChange={onOpenChange}
        summary="2 devices"
      >
        <p>Device list body</p>
      </SettingsSection>,
    )

    const toggle = screen.getByRole('button', { name: 'Devices' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(screen.getByText('2 devices')).toBeTruthy()
    const region = document.getElementById(toggle.getAttribute('aria-controls')!)
    expect(region?.style.display).toBe('none')

    fireEvent.click(toggle)
    expect(onOpenChange).toHaveBeenCalledWith(true)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(screen.queryByText('2 devices')).toBeNull()
    expect(region?.style.display).toBe('')
  })

  it('respects controlled open state and calls onOpenChange when toggled', () => {
    const onOpenChange = vi.fn()
    const { rerender } = render(
      <SettingsSection
        title="Account"
        dataMolId="account"
        collapsible
        open={false}
        onOpenChange={onOpenChange}
        summary="Jane Doe"
      >
        <p>Account fields</p>
      </SettingsSection>,
    )

    const toggle = screen.getByRole('button', { name: 'Account' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(screen.getByText('Jane Doe')).toBeTruthy()

    fireEvent.click(toggle)
    expect(onOpenChange).toHaveBeenCalledWith(true)
    // Controlled open stays false until parent updates prop.
    expect(toggle.getAttribute('aria-expanded')).toBe('false')

    rerender(
      <SettingsSection
        title="Account"
        dataMolId="account"
        collapsible
        open
        onOpenChange={onOpenChange}
        summary="Jane Doe"
      >
        <p>Account fields</p>
      </SettingsSection>,
    )
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(screen.queryByText('Jane Doe')).toBeNull()
  })
})
