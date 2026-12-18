// @vitest-environment jsdom

/**
 * `/model` picker — mode dropdown + host "manage your own models" seam.
 *
 * The picker overlay carries a MODE dropdown (Default / Plan / Execute /
 * Commit messages / Compaction) that re-scopes the OPEN picker in place: a
 * selection then persists to the scoped settings field (`chatModel` /
 * `planModel` / `executeModel` / `commitModel` / `compactModel`) through the
 * same PATCH path the `--plan` etc. flags use — the flags merely preselect the
 * dropdown. Separately, a host that passes `onManageCustomModels` gets an
 * "Add or manage your own models…" row at the bottom of the list; hosts that
 * don't stay unaffected.
 *
 * Real jsdom renders of the actual {@link ChatPanel} driven by a controllable
 * HTTP client — the picker opens by typing `/model ` into the real textarea.
 *
 * @module
 */

import { fireEvent, render, waitFor } from '@testing-library/react'
import type { ReactElement, ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ChatConfig, ChatMessage, ChatProvider } from '@molecule/app-ai-chat'
import type { HttpClient } from '@molecule/app-http'
import { createSimpleI18nProvider } from '@molecule/app-i18n'
import { setIconSet } from '@molecule/app-icons'
import { MODEL_CATALOG_STALE_MS } from '@molecule/app-ide-panel-logic/panels'
import { HttpProvider, I18nProvider, ThemeProvider } from '@molecule/app-react'
import { resetAIModelsCache } from '@molecule/app-react/ai-models'
import {
  ChatProvider as ChatContextProvider,
  resetChatStoresForTests,
} from '@molecule/app-react/chat'
import { setClassMap } from '@molecule/app-ui'
import { classMap } from '@molecule/app-ui-tailwind'

import { ChatPanel } from '../components/ChatPanel.js'
import { buildThemeProvider } from './theme-test-provider.js'

// ── Stubs ───────────────────────────────────────────────────────────────────

/** Per-mode defaults the server sends a free-tier requester. */
const FREE_DEFAULTS = {
  plan: 'free-model',
  execute: 'execute-default',
  commit: 'free-model',
  compact: 'free-model',
}

const MODELS = [
  {
    id: 'free-model',
    provider: 'deepseek',
    label: 'Free Model',
    description: 'the free one',
    contextWindow: 100_000,
    maxOutputTokens: 8_000,
    supportsThinking: false,
    thinkingBudgetTokens: 0,
    thinkingConfigurable: false,
    supportsVision: false,
    supportsPromptCaching: false,
    supportsTools: true,
    inputPricePerMTok: 0.5,
    outputPricePerMTok: 2,
    cacheReadPricePerMTok: 0,
    cacheWritePricePerMTok: 0,
    knowledgeCutoff: '2025-01-01',
    freeTier: true,
  },
  {
    id: 'pro-model',
    provider: 'anthropic',
    label: 'Pro Model',
    description: 'the paid one',
    contextWindow: 200_000,
    maxOutputTokens: 16_000,
    supportsThinking: false,
    thinkingBudgetTokens: 0,
    thinkingConfigurable: false,
    supportsVision: false,
    supportsPromptCaching: false,
    supportsTools: true,
    inputPricePerMTok: 3,
    outputPricePerMTok: 15,
    cacheReadPricePerMTok: 0,
    cacheWritePricePerMTok: 0,
    knowledgeCutoff: '2025-06-01',
    freeTier: false,
  },
  // A non-free model the SERVER names as the free tier's execute default
  // (`GET /ai/models` `defaults`) — the client must learn that from the
  // server, never from the model's id.
  {
    id: 'execute-default',
    provider: 'vendor',
    label: 'Execute Default',
    description: 'the server-sent execute default',
    contextWindow: 128_000,
    maxOutputTokens: 8_000,
    supportsThinking: false,
    thinkingBudgetTokens: 0,
    thinkingConfigurable: false,
    supportsVision: false,
    supportsPromptCaching: false,
    supportsTools: true,
    inputPricePerMTok: 0.6,
    outputPricePerMTok: 2.2,
    cacheReadPricePerMTok: 0,
    cacheWritePricePerMTok: 0,
    knowledgeCutoff: '2025-03-01',
    freeTier: false,
  },
]

type PatchCall = { path: string; body: unknown }

/**
 * An {@link HttpClient} whose GETs serve the model catalog + empty project
 * settings, whose PATCHes are recorded, and whose other requests reject (every
 * other caller in the mounted tree catches its own failure).
 *
 * @param patchCalls - Sink for recorded PATCH calls.
 * @returns A controllable HTTP client.
 */
function buildHttpClient(
  patchCalls: PatchCall[],
  getModels: () => typeof MODELS = () => MODELS,
): HttpClient {
  const reject = (): Promise<never> => Promise.reject(new Error('http disabled in test'))
  const get = async (path: string): Promise<unknown> => {
    if (path.startsWith('/ai/models'))
      return { data: { models: getModels(), defaults: FREE_DEFAULTS } }
    if (/^\/projects\/[^/]+$/.test(path)) return { data: { settings: {} } }
    return Promise.reject(new Error('http disabled in test'))
  }
  return {
    baseURL: '',
    defaultHeaders: {},
    request: reject,
    get: get as HttpClient['get'],
    post: reject,
    put: reject,
    patch: (async (path: string, body: unknown) => {
      patchCalls.push({ path, body })
      return { data: {} }
    }) as HttpClient['patch'],
    delete: reject,
    addRequestInterceptor: () => () => {},
    addResponseInterceptor: () => () => {},
    addErrorInterceptor: () => () => {},
    setAuthToken: () => {},
    getAuthToken: () => null,
    onAuthError: () => () => {},
  }
}

/**
 * A {@link ChatProvider} whose `loadHistory` resolves empty, so the panel
 * mounts deterministically with no network or streaming.
 *
 * @returns A stub chat provider.
 */
function buildChatProvider(): ChatProvider {
  return {
    name: 'stub',
    sendMessage: async (): Promise<void> => {},
    abort: (): void => {},
    clearHistory: async (): Promise<void> => {},
    loadHistory: async (_config: ChatConfig): Promise<ChatMessage[]> => [],
  }
}

/**
 * An in-memory {@link Storage} (see the report-icon test for why jsdom's needs
 * replacing here).
 *
 * @returns A fresh, empty storage.
 */
function makeStorage(): Storage {
  const store = new Map<string, string>()
  return {
    get length(): number {
      return store.size
    },
    clear(): void {
      store.clear()
    },
    getItem(key: string): string | null {
      const value = store.get(key)
      return value === undefined ? null : value
    },
    key(index: number): string | null {
      return Array.from(store.keys())[index] ?? null
    },
    removeItem(key: string): void {
      store.delete(key)
    },
    setItem(key: string, value: string): void {
      store.set(key, String(value))
    },
  }
}

/**
 * Renders {@link ChatPanel} inside all the contexts it needs.
 *
 * @param patchCalls - Sink for recorded PATCH calls.
 * @param projectId - Project id (vary per test so each gets a fresh models scope).
 * @param onManageCustomModels - Optional host seam under test.
 * @param isPro - Paid-plan flag (default true; false exercises the free-tier locks).
 * @returns The rendered container.
 */
function renderChatPanel(
  patchCalls: PatchCall[],
  projectId: string,
  onManageCustomModels?: () => void,
  isPro = true,
  getModels?: () => typeof MODELS,
): HTMLElement {
  const wrap = (children: ReactNode): ReactElement => (
    <I18nProvider provider={createSimpleI18nProvider('en')}>
      <ThemeProvider provider={buildThemeProvider()}>
        <HttpProvider client={buildHttpClient(patchCalls, getModels)}>
          <ChatContextProvider provider={buildChatProvider()}>{children}</ChatContextProvider>
        </HttpProvider>
      </ThemeProvider>
    </I18nProvider>
  )
  const { container } = render(
    wrap(
      <ChatPanel projectId={projectId} isPro={isPro} onManageCustomModels={onManageCustomModels} />,
    ),
  )
  return container
}

/**
 * Opens the `/model` picker by typing into the panel's real textarea.
 *
 * @param container - The rendered panel container.
 * @returns The mode dropdown element once the picker is open.
 */
async function openModelPicker(container: HTMLElement): Promise<HTMLSelectElement> {
  const textarea = (await waitFor(() => {
    const el = container.querySelector('textarea')
    if (!el) throw new Error('chat textarea not mounted')
    return el
  })) as HTMLTextAreaElement
  fireEvent.change(textarea, { target: { value: '/model ' } })
  return (await waitFor(() => {
    const el = container.querySelector('[data-mol-id="chat-model-mode-select"]')
    if (!el) throw new Error('model picker not open')
    return el
  })) as HTMLSelectElement
}

beforeEach(() => {
  setClassMap(classMap)
  setIconSet(
    new Proxy(
      {},
      {
        get: (_target, name) => ({
          paths: [{ d: `glyph:${String(name)}` }],
          viewBox: '0 0 16 16',
        }),
      },
    ),
  )
  resetChatStoresForTests()
  resetAIModelsCache()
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
  Element.prototype.scrollIntoView = (): void => {}
})

afterEach(() => {
  document.body.innerHTML = ''
})

/**
 * The picker row button whose label matches, or null.
 *
 * @param container - The rendered panel container.
 * @param label - The model label to look for.
 * @returns The matching row button.
 */
function modelRow(container: HTMLElement, label: string): HTMLButtonElement | null {
  return (
    Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes(label)) ??
    null
  )
}

describe('ChatPanel /model picker — mode dropdown + manage seam', () => {
  it('opens scoped to the LIVE mode, with all five mode options each naming its active model', async () => {
    const container = renderChatPanel([], 'proj-picker-1')
    const modeSelect = await openModelPicker(container)

    // A plain /model targets the mode the user is IN (this conversation never
    // entered plan mode, so it is execute) — a pick moves that mode's model,
    // not the legacy both-modes chatModel. Default stays selectable below.
    expect(modeSelect.value).toBe('execute')
    const labels = Array.from(modeSelect.options).map((o) => o.textContent ?? '')
    expect(modeSelect.options.length).toBe(5)
    expect(labels[0]).toContain('Default')
    expect(labels[1]).toContain('Plan')
    expect(labels[2]).toContain('Execute')
    expect(labels[3]).toContain('Commit messages')
    expect(labels[4]).toContain('Compaction')
    // Every unset mode NAMES the model it actually resolves to — the
    // server-sent per-mode default — never a vague "Follows default model"
    // (which once mislabeled plan mode while the server planned with its own
    // plan default, prod 2026-08-13).
    expect(labels[1]).toContain('Default (Free Model)')
    expect(labels[2]).toContain('Default (Execute Default)')
    expect(labels[3]).toContain('Default (Free Model)')
  })

  it('re-scopes the open picker: a selection persists to the dropdown mode settings key', async () => {
    const patchCalls: PatchCall[] = []
    const container = renderChatPanel(patchCalls, 'proj-picker-2')
    const modeSelect = await openModelPicker(container)

    fireEvent.change(modeSelect, { target: { value: 'commit' } })
    const row = await waitFor(() => {
      const el = modelRow(container, 'Pro Model')
      if (!el) throw new Error('model row not rendered')
      return el
    })
    fireEvent.click(row)

    await waitFor(() =>
      expect(
        patchCalls.some(
          (c) =>
            c.path === '/projects/proj-picker-2' &&
            (c.body as { settings?: { commitModel?: string } }).settings?.commitModel ===
              'pro-model',
        ),
      ).toBe(true),
    )
  })

  it('a /model --plan flag preselects the dropdown, and Default scope persists chatModel', async () => {
    const patchCalls: PatchCall[] = []
    const container = renderChatPanel(patchCalls, 'proj-picker-3')
    const textarea = (await waitFor(() => {
      const el = container.querySelector('textarea')
      if (!el) throw new Error('chat textarea not mounted')
      return el
    })) as HTMLTextAreaElement

    fireEvent.change(textarea, { target: { value: '/model --plan ' } })
    const modeSelect = (await waitFor(() => {
      const el = container.querySelector('[data-mol-id="chat-model-mode-select"]')
      if (!el) throw new Error('model picker not open')
      return el
    })) as HTMLSelectElement
    expect(modeSelect.value).toBe('plan')

    // Switch back to Default in place — the selection now sets the legacy
    // single chatModel.
    fireEvent.change(modeSelect, { target: { value: '' } })
    const row = await waitFor(() => {
      const el = modelRow(container, 'Free Model')
      if (!el) throw new Error('model row not rendered')
      return el
    })
    fireEvent.click(row)

    await waitFor(() =>
      expect(
        patchCalls.some(
          (c) =>
            c.path === '/projects/proj-picker-3' &&
            (c.body as { settings?: { chatModel?: string } }).settings?.chatModel === 'free-model',
        ),
      ).toBe(true),
    )
  })

  it("splits the locked pill by reason: another mode's free model is never labeled Pro", async () => {
    const patchCalls: PatchCall[] = []
    const container = renderChatPanel(patchCalls, 'proj-picker-6', undefined, false)
    const modeSelect = await openModelPicker(container)
    fireEvent.change(modeSelect, { target: { value: 'plan' } })

    const pillsOf = (label: string): string[] => {
      const row = modelRow(container, label)
      if (!row) throw new Error(`row ${label} not rendered`)
      return Array.from(row.querySelectorAll('span')).map((s) => s.textContent ?? '')
    }
    // The server-sent execute default in the plan scope is a mode mismatch —
    // muted "free in execute", never "Pro".
    await waitFor(() => expect(pillsOf('Execute Default')).toContain('free in execute'))
    expect(pillsOf('Execute Default')).not.toContain('Pro')
    // A genuinely paid model keeps the Pro pill.
    expect(pillsOf('Pro Model')).toContain('Pro')
    // The free-tier model is selectable in plan — no pill of either kind.
    expect(pillsOf('Free Model')).not.toContain('Pro')
    expect(pillsOf('Free Model')).not.toContain('free in execute')

    // Clicking the mode-locked row shows the plain one-liner, NOT the paid
    // upgrade pitch, and never persists a selection.
    fireEvent.click(modelRow(container, 'Execute Default') as HTMLButtonElement)
    await waitFor(() => {
      if (!container.textContent?.includes('used in execute mode')) {
        throw new Error('mode card not shown')
      }
    })
    expect(container.textContent).not.toContain('available on Pro')
    expect(patchCalls).toHaveLength(0)
  })

  it('allows free users to pick and type models strictly cheaper than the free-tier default', async () => {
    const modelsWithCheaper = [
      ...MODELS,
      {
        ...MODELS[0],
        id: 'cheaper-model',
        provider: 'qwen',
        label: 'Cheaper Model',
        description: 'strictly cheaper than free-model',
        inputPricePerMTok: 0.1,
        outputPricePerMTok: 0.4,
        cacheReadPricePerMTok: 0,
        cacheWritePricePerMTok: 0,
        freeTier: false,
      },
    ]
    const patchCalls: PatchCall[] = []
    const container = renderChatPanel(
      patchCalls,
      'proj-picker-cheaper',
      undefined,
      false,
      () => modelsWithCheaper,
    )
    const modeSelect = await openModelPicker(container)
    fireEvent.change(modeSelect, { target: { value: 'plan' } })

    const cheaperRow = await waitFor(() => {
      const el = modelRow(container, 'Cheaper Model')
      if (!el) throw new Error('cheaper model row not rendered')
      return el
    })
    const cheaperPills = Array.from(cheaperRow.querySelectorAll('span')).map(
      (s) => s.textContent ?? '',
    )
    expect(cheaperPills).not.toContain('Pro')
    expect(cheaperPills).not.toContain('free in execute')

    // Typing `/model cheaper-model` and submitting persists the choice without
    // showing the Pro upgrade card.
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement
    const sendButton = container.querySelector(
      '[data-mol-id="chat-send-button"]',
    ) as HTMLButtonElement
    fireEvent.change(textarea, { target: { value: '/model cheaper-model' } })
    fireEvent.click(sendButton)

    await waitFor(() =>
      expect(
        patchCalls.some(
          (c) =>
            c.path === '/projects/proj-picker-cheaper' &&
            (c.body as { settings?: { executeModel?: string } }).settings?.executeModel ===
              'cheaper-model',
        ),
      ).toBe(true),
    )
    expect(container.textContent).not.toContain('available on Pro')

    // Typing a pricier model is still blocked on the free tier.
    const patchCountAfterCheaper = patchCalls.length
    fireEvent.change(textarea, { target: { value: '/model pro-model' } })
    fireEvent.click(sendButton)
    await waitFor(() => {
      if (!container.textContent?.includes('available on Pro')) {
        throw new Error('Pro upgrade card not shown for paid model')
      }
    })
    expect(patchCalls).toHaveLength(patchCountAfterCheaper)
  })

  it('hides the manage row without the host prop, shows + fires it with the prop', async () => {
    // Without the prop: no row.
    let container = renderChatPanel([], 'proj-picker-4')
    await openModelPicker(container)
    expect(container.querySelector('[data-mol-id="chat-model-manage-custom"]')).toBeNull()
    document.body.innerHTML = ''
    resetChatStoresForTests()

    // With the prop: the action renders as an ANCHORED footer — a sibling
    // AFTER the scrolling list, never a row inside it, so it stays visible at
    // any scroll position — and clicking it closes the picker and invokes the
    // callback.
    const onManage = vi.fn()
    container = renderChatPanel([], 'proj-picker-5', onManage)
    await openModelPicker(container)
    const row = container.querySelector(
      '[data-mol-id="chat-model-manage-custom"]',
    ) as HTMLButtonElement
    expect(row).not.toBeNull()
    expect(
      (row.parentElement as HTMLElement).style.overflowY,
      'the footer must sit OUTSIDE the scrollable list',
    ).not.toBe('auto')
    expect(
      (row.previousElementSibling as HTMLElement).style.overflowY,
      'the scrollable model list is the footer’s preceding sibling',
    ).toBe('auto')
    fireEvent.click(row)
    expect(onManage).toHaveBeenCalledTimes(1)
    // The host receives the mode a "Use" in its provider modal should target —
    // the picker's scoped mode (the live conversation mode here, since the
    // picker opened unscoped and this conversation never entered plan mode).
    expect(onManage).toHaveBeenCalledWith({ mode: 'execute' })
    await waitFor(() =>
      expect(container.querySelector('[data-mol-id="chat-model-mode-select"]')).toBeNull(),
    )
  })

  it('opens the model picker on the /models alias and filters by provider name', async () => {
    const container = renderChatPanel([], 'proj-picker-alias')
    const textarea = (await waitFor(() => {
      const el = container.querySelector('textarea')
      if (!el) throw new Error('chat textarea not mounted')
      return el
    })) as HTMLTextAreaElement

    // Typing `/models` in the slash-command menu matches `/model` via its alias
    // and surfaces the command menu header + current-model state pill.
    fireEvent.change(textarea, { target: { value: '/models' } })
    await waitFor(() => {
      const menu = container.querySelector('[data-mol-id="chat-command-menu"]')
      if (!menu) throw new Error('command menu not open')
      expect(menu.querySelector('[data-mol-id="chat-command-menu-header"]')?.textContent).toContain(
        'Slash commands',
      )
      expect(menu.querySelector('[data-mol-id="chat-command-state-model"]')).not.toBeNull()
    })

    // Adding a space + provider query opens the model picker filtered by provider.
    fireEvent.change(textarea, { target: { value: '/models deepseek' } })
    await waitFor(() => {
      expect(container.querySelector('[data-mol-id="chat-model-picker"]')).not.toBeNull()
      expect(modelRow(container, 'Free Model')).not.toBeNull()
    })
    expect(modelRow(container, 'Pro Model')).toBeNull()
  })

  it('revalidates the model catalog silently when reopening the picker after the stale window', async () => {
    let now = 1_700_000_000_000
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now)
    let catalog = [...MODELS]
    let fetchCount = 0
    try {
      const container = renderChatPanel([], 'proj-picker-revalidate', undefined, true, () => {
        fetchCount += 1
        return catalog
      })
      const textarea = (await waitFor(() => {
        const el = container.querySelector('textarea')
        if (!el) throw new Error('chat textarea not mounted')
        return el
      })) as HTMLTextAreaElement

      // Initial open uses the fresh catalog from mount without a duplicate fetch.
      fireEvent.change(textarea, { target: { value: '/model ' } })
      await waitFor(() => expect(modelRow(container, 'Free Model')).not.toBeNull())
      expect(fetchCount).toBe(1)

      // Close, advance past the stale window, and add a new model server-side.
      fireEvent.change(textarea, { target: { value: '' } })
      now += MODEL_CATALOG_STALE_MS + 1_000
      catalog = [
        ...MODELS,
        {
          ...MODELS[0],
          id: 'fresh-model',
          provider: 'google',
          label: 'Fresh Model',
          description: 'added after mount',
          freeTier: false,
        },
      ]

      // Reopening refreshes silently and surfaces the new model without a page reload.
      fireEvent.change(textarea, { target: { value: '/models ' } })
      await waitFor(() => expect(modelRow(container, 'Fresh Model')).not.toBeNull())
      expect(fetchCount).toBe(2)
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('does not double-pad model rows when accentCard adds left padding on the outer wrapper', async () => {
    const accentPadToken = classMap
      .accentCard({ tone: 'custom' })
      .split(/\s+/)
      .find((token) => token.startsWith('pl-'))
    expect(accentPadToken).toBeDefined()
    const styleEl = document.createElement('style')
    styleEl.textContent = `.${accentPadToken!.replace(/([[\]])/g, '\\$1')} { padding-left: 30px; }`
    document.head.appendChild(styleEl)
    try {
      const modelsWithRegion = [
        MODELS[0],
        {
          ...MODELS[1],
          id: 'regional-model',
          provider: 'deepseek',
          label: 'Regional Model',
          regions: ['cn', 'us'] as const,
        },
      ]
      const container = renderChatPanel(
        [],
        'proj-picker-padding',
        undefined,
        true,
        () => modelsWithRegion as unknown as typeof MODELS,
      )
      await openModelPicker(container)

      const standardButton = modelRow(container, 'Free Model') as HTMLButtonElement
      const standardWrapper = standardButton.parentElement as HTMLElement
      expect(standardWrapper.className).toContain(accentPadToken!)
      const standardWrapperPadLeft = parseFloat(getComputedStyle(standardWrapper).paddingLeft)
      const standardButtonPadLeft = parseFloat(getComputedStyle(standardButton).paddingLeft)
      expect(standardWrapperPadLeft).toBe(0)
      expect(standardButtonPadLeft).toBe(30)
      expect(standardWrapperPadLeft + standardButtonPadLeft).toBe(30)

      const regionalButton = modelRow(container, 'Regional Model') as HTMLButtonElement
      const regionalWrapper = regionalButton.parentElement as HTMLElement
      const regionBar = regionalButton.nextElementSibling as HTMLElement
      expect(regionBar).not.toBeNull()
      const regionalWrapperPadLeft = parseFloat(getComputedStyle(regionalWrapper).paddingLeft)
      const regionalButtonPadLeft = parseFloat(getComputedStyle(regionalButton).paddingLeft)
      const regionBarPadLeft = parseFloat(getComputedStyle(regionBar).paddingLeft)
      expect(regionalWrapperPadLeft).toBe(0)
      expect(regionalWrapperPadLeft + regionalButtonPadLeft).toBe(30)
      expect(regionalWrapperPadLeft + regionBarPadLeft).toBe(30)
    } finally {
      styleEl.remove()
    }
  })
})
