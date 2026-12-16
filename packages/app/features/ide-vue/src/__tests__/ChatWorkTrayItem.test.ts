// @vitest-environment jsdom
/**
 * Composable `<ChatWorkTrayItem>` inside `<ChatPanel>` and standalone.
 *
 * @module
 */

import '@molecule/app-framework-conformance/ui/setup'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createApp, defineComponent, h, nextTick, ref, type VNodeChild } from 'vue'

import { createSimpleI18nProvider, setProvider } from '@molecule/app-i18n'
import { setIconSet } from '@molecule/app-icons'
import { setClassMap } from '@molecule/app-ui'
import { classMap } from '@molecule/app-ui-tailwind'
import { moleculePlugin } from '@molecule/app-vue'
import { createChatPlugin, resetChatStoresForTests } from '@molecule/app-vue/chat'

import { ChatPanel, ChatWorkTrayItem } from '../index.js'
import { buildChatProvider, buildRejectingHttpClient, makeStorage } from './chat-panel-harness.js'
import { buildThemeProvider } from './theme-test-provider.js'

let activeApp: ReturnType<typeof createApp> | null = null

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
      await nextTick()
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }
}

/**
 * Mounts a Vue root with the plugins `ChatPanel` expects.
 *
 * @param render - Root render function.
 * @returns The container element.
 */
function mountWithProviders(render: () => VNodeChild): HTMLElement {
  activeApp?.unmount()
  document.body.innerHTML = ''
  const container = document.createElement('div')
  document.body.appendChild(container)
  const app = createApp(defineComponent({ render }))
  app.use(moleculePlugin, {
    i18n: createSimpleI18nProvider('en'),
    theme: buildThemeProvider(),
    http: buildRejectingHttpClient(),
  })
  app.use(createChatPlugin(buildChatProvider([])))
  app.mount(container)
  activeApp = app
  return container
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
    activeApp?.unmount()
    activeApp = null
    document.body.innerHTML = ''
  })

  it('renders inline with className outside a ChatPanel', () => {
    const container = mountWithProviders(() =>
      h(ChatWorkTrayItem, { className: 'custom-tray-chip' }, () =>
        h('button', { type: 'button' }, '3 updates'),
      ),
    )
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
    const showItem = ref(true)
    const container = mountWithProviders(() =>
      h(
        ChatPanel,
        { projectId: 'proj-tray' },
        showItem.value
          ? {
              default: () =>
                h(ChatWorkTrayItem, { className: 'updates-chip' }, () =>
                  h('button', { type: 'button' }, '4 updates'),
                ),
            }
          : undefined,
      ),
    )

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
    await waitFor(() => {
      expect(container.querySelector('[data-mol-id="work-card"]')).toBeNull()
      expect(container.querySelector('[data-mol-id="chat-work-tray-item"]')).toBeNull()
    })

    // Closing the command menu restores WorkCard and the portaled item.
    input!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await waitFor(() => {
      const workCard = container.querySelector('[data-mol-id="work-card"]')
      expect(workCard?.querySelector('[data-mol-id="chat-work-tray-item"]')?.textContent).toBe(
        '4 updates',
      )
    })

    // Unmounting the item hides the work tray again when no other work is active.
    showItem.value = false
    await waitFor(() => {
      expect(container.querySelector('[data-mol-id="work-card"]')).toBeNull()
    })
  })
})
