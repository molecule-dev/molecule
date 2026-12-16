// @vitest-environment jsdom
/**
 * Composable `<ChatWorkTrayItem>` inside `<ChatPanel>` and standalone.
 *
 * @module
 */

import '@molecule/app-framework-conformance/ui/setup'
import { flushSync, mount, tick, unmount } from 'svelte'
import { writable } from 'svelte/store'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { createSimpleI18nProvider, setProvider } from '@molecule/app-i18n'
import { setIconSet } from '@molecule/app-icons'
import { resetChatStoresForTests } from '@molecule/app-svelte/chat'
import { setClassMap } from '@molecule/app-ui'
import { classMap } from '@molecule/app-ui-tailwind'

import { buildChatProvider, buildRejectingHttpClient, makeStorage } from './chat-panel-harness.js'
import ChatWorkTrayItemHost from './ChatWorkTrayItemHost.svelte'
import { buildThemeProvider } from './theme-test-provider.js'

let activeInstance: ReturnType<typeof mount> | null = null

/**
 * Polls until `predicate` stops throwing.
 *
 * @param predicate - Assertion to retry.
 * @param timeout - Max wait in milliseconds.
 */
async function waitFor(predicate: () => void, timeout = 1500): Promise<void> {
  const started = Date.now()
  for (;;) {
    try {
      predicate()
      return
    } catch (error) {
      if (Date.now() - started > timeout) throw error
      await tick()
      flushSync()
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }
}

describe('ChatWorkTrayItem', () => {
  beforeEach(() => {
    setClassMap(classMap)
    setProvider(createSimpleI18nProvider('en'))
    setIconSet(new Proxy({}, { get: () => ({ paths: [] }) }) as never)
    resetChatStoresForTests()
    Object.defineProperty(globalThis, 'localStorage', {
      value: makeStorage(),
      configurable: true,
      writable: true,
    })
    Object.defineProperty(globalThis, 'sessionStorage', {
      value: makeStorage(),
      configurable: true,
      writable: true,
    })
  })

  afterEach(() => {
    if (activeInstance) {
      unmount(activeInstance)
      activeInstance = null
    }
    document.body.innerHTML = ''
    resetChatStoresForTests()
  })

  it('renders inline with className outside a ChatPanel', () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    activeInstance = mount(ChatWorkTrayItemHost, {
      target: container,
      props: {
        mode: 'standalone',
        http: buildRejectingHttpClient(),
        chat: buildChatProvider([]),
        theme: buildThemeProvider(),
        showItem: writable(true),
        className: 'custom-tray-chip',
        label: '3 updates',
      },
    })
    flushSync()

    const item = container.querySelector<HTMLElement>('[data-mol-id="chat-work-tray-item"]')
    expect(item).not.toBeNull()
    expect(item?.tagName).toBe('SPAN')
    expect(item?.classList.contains('custom-tray-chip')).toBe(true)
    expect(item?.style.display).toBe('inline-flex')
    expect(item?.style.alignItems).toBe('center')
    expect(item?.style.gap).toBe('6px')
    expect(item?.textContent).toBe('3 updates')
  })

  it('opens WorkCard inside ChatPanel, portals children into the tray row, and hides while a popup is open', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const showItem = writable(true)
    activeInstance = mount(ChatWorkTrayItemHost, {
      target: container,
      props: {
        mode: 'panel',
        http: buildRejectingHttpClient(),
        chat: buildChatProvider([]),
        theme: buildThemeProvider(),
        showItem,
        className: 'updates-chip',
        label: '4 updates',
      },
    })
    flushSync()

    await waitFor(() => {
      const workCard = container.querySelector('[data-mol-id="work-card"]')
      expect(workCard).not.toBeNull()
      const item = workCard?.querySelector('[data-mol-id="chat-work-tray-item"]')
      expect(item).not.toBeNull()
      expect(item?.classList.contains('updates-chip')).toBe(true)
      expect(item?.textContent).toBe('4 updates')
    })

    // Opening the command menu hides WorkCard and suppresses the portaled item.
    const input = container.querySelector<HTMLTextAreaElement>('[data-mol-chat-input]')
    expect(input).not.toBeNull()
    input!.value = '/'
    input!.dispatchEvent(new Event('input', { bubbles: true }))
    flushSync()
    await waitFor(() => {
      expect(container.querySelector('[data-mol-id="work-card"]')).toBeNull()
      expect(container.querySelector('[data-mol-id="chat-work-tray-item"]')).toBeNull()
    })

    // Closing the command menu restores WorkCard and the portaled item.
    input!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    flushSync()
    await waitFor(() => {
      const workCard = container.querySelector('[data-mol-id="work-card"]')
      expect(workCard?.querySelector('[data-mol-id="chat-work-tray-item"]')?.textContent).toBe(
        '4 updates',
      )
    })

    // Unmounting the item hides the work tray again when no other work is active.
    showItem.set(false)
    flushSync()
    await waitFor(() => {
      expect(container.querySelector('[data-mol-id="work-card"]')).toBeNull()
    })
  })
})
