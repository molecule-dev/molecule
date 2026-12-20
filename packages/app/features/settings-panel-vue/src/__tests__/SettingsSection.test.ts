// @vitest-environment jsdom

/**
 * Unit tests for the Vue `SettingsSection` — a port of
 * `@molecule/app-settings-panel-react/src/__tests__/SettingsSection.test.tsx`:
 * card framing by default (`variant="plain"` omits it), uncontrolled
 * expand/collapse with collapsed summary, and controlled `open` state with
 * `headerAddon` kept outside the toggle button.
 *
 * @module
 */

import '@molecule/app-framework-conformance/ui/setup'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type App, createApp, defineComponent, h, nextTick, ref, type VNodeChild } from 'vue'

import { setClassMap, type UIClassMap } from '@molecule/app-ui'

import { SettingsSection } from '../SettingsSection.js'
import type { SettingsSectionProps } from '../types.js'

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

const mounted: App[] = []

/**
 * Mounts a reactive host rendering `SettingsSection` so tests can re-render with updated props.
 *
 * @param initialProps - Initial props for `SettingsSection`.
 * @param body - Default slot renderer.
 * @returns A helper to update props and flush Vue reactivity.
 */
async function mountSection(
  initialProps: SettingsSectionProps,
  body: () => VNodeChild,
): Promise<{ rerender: (nextProps: SettingsSectionProps) => Promise<void> }> {
  document.body.innerHTML = ''
  const host = document.createElement('div')
  document.body.appendChild(host)
  const currentProps = ref<SettingsSectionProps>(initialProps)
  const Host = defineComponent({
    name: 'SettingsSectionHost',
    setup() {
      return () => h(SettingsSection, currentProps.value, { default: body })
    },
  })
  const app = createApp(Host)
  mounted.push(app)
  app.mount(host)
  await nextTick()
  return {
    rerender: async (nextProps: SettingsSectionProps) => {
      currentProps.value = nextProps
      await nextTick()
    },
  }
}

beforeEach(() => {
  setClassMap(buildStubClassMap())
})

afterEach(() => {
  for (const app of mounted.splice(0)) app.unmount()
  document.body.innerHTML = ''
  vi.clearAllMocks()
})

describe('<SettingsSection>', () => {
  it('renders bordered rounded card framing by default and omits it for variant="plain"', async () => {
    const { rerender } = await mountSection({ title: 'Devices', dataMolId: 'devices' }, () => [
      h('p', 'Device list'),
    ])

    const section = document.querySelector('[data-mol-id="devices"]')
    expect(section?.className).toContain('borderWidth(1)')
    expect(section?.className).toContain('borderColor("border")')
    expect(section?.className).toContain('cornerRadius("xl")')
    expect(section?.className).toContain('sp("p",4)')

    await rerender({ title: 'Devices', dataMolId: 'devices', variant: 'plain' })

    expect(section?.className).not.toContain('borderWidth(1)')
    expect(section?.className).not.toContain('cornerRadius("xl")')
  })

  it('toggles collapsed content and shows summary when collapsed (uncontrolled)', async () => {
    const onOpenChange = vi.fn()
    await mountSection(
      {
        title: 'Devices',
        dataMolId: 'devices',
        collapsible: true,
        defaultOpen: false,
        onOpenChange,
        summary: '2 devices',
      },
      () => [h('p', 'Device list body')],
    )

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
    await nextTick()
    expect(onOpenChange).toHaveBeenCalledWith(true)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(document.body.textContent).not.toContain('2 devices')
    expect(region?.style.display).toBe('')
  })

  it('respects controlled open state and calls onOpenChange when toggled', async () => {
    const onOpenChange = vi.fn()
    const { rerender } = await mountSection(
      {
        title: 'Account',
        dataMolId: 'account',
        collapsible: true,
        open: false,
        onOpenChange,
        summary: 'Jane Doe',
      },
      () => [h('p', 'Account fields')],
    )

    const toggle = document.querySelector(
      'button[data-mol-id="account-toggle"]',
    ) as HTMLButtonElement
    expect(toggle).toBeTruthy()
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(document.body.textContent).toContain('Jane Doe')

    toggle.click()
    await nextTick()
    expect(onOpenChange).toHaveBeenCalledWith(true)
    // Controlled open stays false until parent updates prop.
    expect(toggle.getAttribute('aria-expanded')).toBe('false')

    await rerender({
      title: 'Account',
      dataMolId: 'account',
      collapsible: true,
      open: true,
      onOpenChange,
      summary: 'Jane Doe',
    })
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(document.body.textContent).not.toContain('Jane Doe')
  })
})
