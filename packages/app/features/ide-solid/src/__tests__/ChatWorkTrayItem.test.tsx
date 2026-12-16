// @vitest-environment jsdom
/**
 * Composable `<ChatWorkTrayItem>` inside `<ChatPanel>` and standalone.
 *
 * @module
 */

import '@molecule/app-framework-conformance/ui/setup'
import { createSignal, type JSX, Show } from 'solid-js'
import { render } from 'solid-js/web'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ChatConfig, ChatEventHandler, ChatProvider } from '@molecule/app-ai-chat'
import type { HttpClient } from '@molecule/app-http'
import { createSimpleI18nProvider, setProvider } from '@molecule/app-i18n'
import { setIconSet } from '@molecule/app-icons'
import { HttpContext, ThemeContext } from '@molecule/app-solid'
import { ChatContext, resetChatStoresForTests } from '@molecule/app-solid/chat'
import { setClassMap } from '@molecule/app-ui'
import { classMap } from '@molecule/app-ui-tailwind'

import { ChatPanel, ChatWorkTrayItem } from '../index.js'
import { buildThemeProvider } from './theme-test-provider.js'

let dispose: (() => void) | null = null

function buildChatProvider(): ChatProvider {
  return {
    name: 'stub',
    sendMessage: async (
      _message: string,
      _config: ChatConfig,
      onEvent: ChatEventHandler,
    ): Promise<void> => {
      onEvent({ type: 'done' })
    },
    abort: (): void => {},
    clearHistory: async (): Promise<void> => {},
    loadHistory: async () => [],
  }
}

function buildHttpClient(): HttpClient {
  const reject = (): Promise<never> => Promise.reject(new Error('unused in test'))
  return {
    baseURL: '',
    defaultHeaders: {},
    request: vi.fn(reject),
    get: vi.fn(reject),
    post: vi.fn(reject),
    put: vi.fn(reject),
    patch: vi.fn(reject),
    delete: vi.fn(reject),
    addRequestInterceptor: () => () => {},
    addResponseInterceptor: () => () => {},
    addErrorInterceptor: () => () => {},
    setAuthToken: () => {},
    getAuthToken: () => null,
    onAuthError: () => () => {},
  }
}

function mount(view: () => JSX.Element): HTMLElement {
  const container = document.createElement('div')
  document.body.appendChild(container)
  dispose = render(view, container)
  return container
}

describe('ChatWorkTrayItem', () => {
  beforeEach(() => {
    setClassMap(classMap)
    setProvider(createSimpleI18nProvider('en'))
    setIconSet(new Proxy({}, { get: () => ({ paths: [] }) }) as never)
    resetChatStoresForTests()
  })

  afterEach(() => {
    dispose?.()
    dispose = null
    document.body.innerHTML = ''
  })

  it('renders inline with className outside a ChatPanel', () => {
    const container = mount(() => (
      <ChatWorkTrayItem className="custom-tray-chip">
        <button type="button">3 updates</button>
      </ChatWorkTrayItem>
    ))
    const item = container.querySelector<HTMLElement>('[data-mol-id="chat-work-tray-item"]')
    expect(item).not.toBeNull()
    expect(item?.tagName).toBe('SPAN')
    expect(item?.classList.contains('custom-tray-chip')).toBe(true)
    expect(item?.style.display).toBe('inline-flex')
    expect(item?.style.alignItems).toBe('center')
    expect(item?.style.gap).toBe('6px')
    expect(item?.textContent).toBe('3 updates')
  })

  it('opens WorkCard inside ChatPanel, hides while a popup is open, and closes on unmount', async () => {
    const [showItem, setShowItem] = createSignal(true)
    const container = mount(() => (
      <ThemeContext.Provider value={buildThemeProvider()}>
        <HttpContext.Provider value={buildHttpClient()}>
          <ChatContext.Provider value={buildChatProvider()}>
            <ChatPanel projectId="proj-tray">
              <Show when={showItem()}>
                <ChatWorkTrayItem className="updates-chip">
                  <button type="button">4 updates</button>
                </ChatWorkTrayItem>
              </Show>
            </ChatPanel>
          </ChatContext.Provider>
        </HttpContext.Provider>
      </ThemeContext.Provider>
    ))

    await vi.waitFor(() => {
      const workCard = container.querySelector('[data-mol-id="work-card"]')
      expect(workCard).not.toBeNull()
      const item = workCard?.querySelector<HTMLElement>('[data-mol-id="chat-work-tray-item"]')
      expect(item).not.toBeNull()
      expect(item?.classList.contains('updates-chip')).toBe(true)
      expect(item?.textContent).toBe('4 updates')
    })

    // Opening the slash command menu hides WorkCard and portals nothing until closed.
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea')
    expect(textarea).not.toBeNull()
    textarea!.value = '/'
    textarea!.dispatchEvent(new Event('input', { bubbles: true }))

    await vi.waitFor(() => {
      expect(container.querySelector('[data-mol-id="work-card"]')).toBeNull()
      expect(container.querySelector('[data-mol-id="chat-work-tray-item"]')).toBeNull()
    })

    // Closing the command menu brings WorkCard and the portaled item back.
    textarea!.value = ''
    textarea!.dispatchEvent(new Event('input', { bubbles: true }))

    await vi.waitFor(() => {
      const workCard = container.querySelector('[data-mol-id="work-card"]')
      expect(workCard?.querySelector('[data-mol-id="chat-work-tray-item"]')?.textContent).toBe(
        '4 updates',
      )
    })

    // Unmounting the item hides the work tray again when no other work is active.
    setShowItem(false)

    await vi.waitFor(() => {
      expect(container.querySelector('[data-mol-id="work-card"]')).toBeNull()
      expect(container.querySelector('[data-mol-id="chat-work-tray-item"]')).toBeNull()
    })
  })
})
