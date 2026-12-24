// @vitest-environment jsdom
/**
 * Deferred post-response auto-check countdown in Solid `ChatPanel`:
 * `deferVerification=1` endpoint wiring, settings hydration, `verification_pending`
 * arming, 1s countdown, pause on input / Pause & Resume buttons, Check now,
 * Cancel + AbortController abort on Cancel or new turn, auto-commit hold while
 * active, and `/verify` error/ok handoff into auto-fix + pending-files refresh.
 *
 * @module
 */

import '@molecule/app-framework-conformance/ui/setup'
import { createSignal } from 'solid-js'
import { render } from 'solid-js/web'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ChatProvider, ChatStreamEvent } from '@molecule/app-ai-chat'
import type { HttpClient, HttpResponse, RequestConfig } from '@molecule/app-http'
import { createSimpleI18nProvider, setProvider } from '@molecule/app-i18n'
import { setIconSet } from '@molecule/app-icons'
import { HttpContext, ThemeContext } from '@molecule/app-solid'
import { ChatContext, resetChatStoresForTests } from '@molecule/app-solid/chat'
import { setClassMap } from '@molecule/app-ui'
import { classMap } from '@molecule/app-ui-tailwind'

import { ChatPanel, type ChatPanelProps } from '../components/ChatPanel.jsx'
import { buildThemeProvider } from './theme-test-provider.js'

const PROJECT_ID = 'proj-autocheck'

/** Builds a full {@link HttpResponse} for a stub to resolve with. */
function responseOf(data: unknown): HttpResponse<never> {
  return {
    data: data as never,
    status: 200,
    statusText: '200',
    headers: {},
    config: { method: 'GET', url: '' },
  }
}

/** In-memory Storage (Node's experimental web-storage shadows jsdom's). */
function makeStorage(): Storage {
  const store = new Map<string, string>()
  return {
    get length(): number {
      return store.size
    },
    clear: () => store.clear(),
    getItem: (key: string) => store.get(key) ?? null,
    key: (index: number) => Array.from(store.keys())[index] ?? null,
    removeItem: (key: string) => void store.delete(key),
    setItem: (key: string, value: string) => void store.set(key, String(value)),
  }
}

const mounted: { dispose?: () => void } = {}

beforeEach(() => {
  setClassMap(classMap)
  setProvider(createSimpleI18nProvider('en'))
  setIconSet(new Proxy({}, { get: () => ({ paths: [{ d: 'x' }], viewBox: '0 0 16 16' }) }))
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
  Element.prototype.scrollIntoView = (): void => {}
})

afterEach(() => {
  mounted.dispose?.()
  mounted.dispose = undefined
  document.body.innerHTML = ''
  resetChatStoresForTests()
  setProvider(createSimpleI18nProvider())
})

/** Mounts `ChatPanel` with the given HTTP client, chat provider, and optional extra props. */
function mountPanel(
  http: HttpClient,
  provider: ChatProvider,
  extraProps: Partial<ChatPanelProps> = {},
): HTMLElement {
  mounted.dispose?.()
  document.body.innerHTML = ''
  const container = document.createElement('div')
  document.body.appendChild(container)
  mounted.dispose = render(
    () => (
      <ThemeContext.Provider value={buildThemeProvider()}>
        <HttpContext.Provider value={http}>
          <ChatContext.Provider value={provider}>
            <ChatPanel projectId={PROJECT_ID} {...extraProps} />
          </ChatContext.Provider>
        </HttpContext.Provider>
      </ThemeContext.Provider>
    ),
    container,
  )
  return container.ownerDocument.body
}

/** Submits a message through the real composer. */
function submitText(container: HTMLElement, text: string): void {
  const input = container.querySelector<HTMLTextAreaElement>('[data-mol-chat-input]')
  if (!input) throw new Error('composer input not found')
  input.value = text
  input.dispatchEvent(new Event('input', { bubbles: true }))
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
}

/** Types into the composer without submitting. */
function typeText(container: HTMLElement, text: string): void {
  const input = container.querySelector<HTMLTextAreaElement>('[data-mol-chat-input]')
  if (!input) throw new Error('composer input not found')
  input.value = text
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('ChatPanel deferred auto-check countdown', () => {
  it('appends deferVerification=1 to chatEndpoint when deferVerification is true', async () => {
    const seenEndpoints: string[] = []
    const provider: ChatProvider = {
      name: 'stub',
      sendMessage: async (_msg, config, onEvent) => {
        seenEndpoints.push(config.endpoint)
        onEvent({ type: 'done' })
      },
      abort: () => {},
      clearHistory: async () => {},
      loadHistory: async (config) => {
        seenEndpoints.push(config.endpoint)
        return []
      },
    }
    const reject = (): Promise<never> => Promise.reject(new Error('http disabled in test'))
    const http: HttpClient = {
      baseURL: '',
      defaultHeaders: {},
      request: reject,
      get: async (url) => {
        if (url === `/projects/${PROJECT_ID}`) return responseOf({ settings: {} })
        return reject()
      },
      post: reject,
      put: reject,
      patch: reject,
      delete: reject,
      addRequestInterceptor: () => () => {},
      addResponseInterceptor: () => () => {},
      addErrorInterceptor: () => () => {},
      setAuthToken: () => {},
      getAuthToken: () => null,
      onAuthError: () => () => {},
    }

    const container = mountPanel(http, provider, {
      deferVerification: true,
      conversationId: 'conv-42',
    })

    await vi.waitFor(() => {
      expect(container.querySelector('[data-mol-chat-input]')).not.toBeNull()
    })
    submitText(container, 'hello')

    await vi.waitFor(() => {
      expect(seenEndpoints).toContain(
        `/projects/${PROJECT_ID}/chat?conversationId=conv-42&deferVerification=1`,
      )
    })
  })

  it('arms on verification_pending, pauses on input, resumes, and posts /verify on Check now feeding errors into auto-fix', async () => {
    const verifyCalls: Array<{ url: string; data: unknown; signal?: AbortSignal }> = []
    const provider: ChatProvider = {
      name: 'stub',
      sendMessage: async (_msg, _config, onEvent) => {
        await new Promise((resolve) => setTimeout(resolve, 0))
        onEvent({
          type: 'verification_pending',
          changedPaths: ['src/app.ts'],
          integrationMode: true,
          conversationId: 'conv-1',
        } as unknown as ChatStreamEvent)
        onEvent({ type: 'done' })
      },
      abort: () => {},
      clearHistory: async () => {},
      loadHistory: async () => [],
    }

    const reject = (): Promise<never> => Promise.reject(new Error('http disabled in test'))
    const http: HttpClient = {
      baseURL: '',
      defaultHeaders: {},
      request: reject,
      get: async (url) => {
        if (url === `/projects/${PROJECT_ID}`) {
          return responseOf({ settings: { autoCheckSeconds: 4 } })
        }
        return reject()
      },
      post: async (url: string, data?: unknown, config?: RequestConfig) => {
        verifyCalls.push({ url, data, signal: config?.signal })
        return responseOf({
          status: 'error',
          output: 'TS2322: Type string is not assignable to number',
          categories: ['type'],
          changedPaths: ['src/app.ts'],
        })
      },
      put: reject,
      patch: async () => responseOf({}),
      delete: reject,
      addRequestInterceptor: () => () => {},
      addResponseInterceptor: () => () => {},
      addErrorInterceptor: () => () => {},
      setAuthToken: () => {},
      getAuthToken: () => null,
      onAuthError: () => () => {},
    }

    const container = mountPanel(http, provider, { deferVerification: true })
    await vi.waitFor(() => {
      expect(container.querySelector('[data-mol-chat-input]')).not.toBeNull()
    })

    submitText(container, 'edit app.ts')

    const banner = await vi.waitFor(() => {
      const el = container.querySelector<HTMLElement>('[data-mol-id="chat-autocheck-banner"]')
      expect(el).not.toBeNull()
      return el as HTMLElement
    })
    expect(banner.textContent).toContain('Checking code in 4s...')
    expect(banner.textContent).not.toContain('\u2014')

    // Typing pauses the auto-check countdown alongside auto-fix.
    typeText(container, 'wait a sec')
    await vi.waitFor(() => {
      expect(banner.textContent).toContain('Auto-check paused')
      expect(container.querySelector('[data-mol-id="chat-autocheck-resume"]')).not.toBeNull()
    })

    // Clicking Resume unpauses.
    container.querySelector<HTMLButtonElement>('[data-mol-id="chat-autocheck-resume"]')?.click()
    await vi.waitFor(() => {
      expect(container.querySelector('[data-mol-id="chat-autocheck-pause"]')).not.toBeNull()
    })

    // Clicking Check now runs POST /projects/:id/verify immediately and feeds error into auto-fix.
    container.querySelector<HTMLButtonElement>('[data-mol-id="chat-autocheck-now"]')?.click()

    await vi.waitFor(() => {
      expect(verifyCalls).toHaveLength(1)
    })
    expect(verifyCalls[0]!.url).toBe(`/projects/${PROJECT_ID}/verify`)
    expect(verifyCalls[0]!.data).toEqual({
      changedPaths: ['src/app.ts'],
      integrationMode: true,
      conversationId: 'conv-1',
    })
    expect(verifyCalls[0]!.signal).toBeInstanceOf(AbortSignal)

    // Auto-check banner disappears once done and auto-fix banner arms with the error.
    await vi.waitFor(() => {
      expect(container.querySelector('[data-mol-id="chat-autocheck-banner"]')).toBeNull()
      expect(container.querySelector('[data-mol-id="chat-autofix-cancel"]')).not.toBeNull()
    })
  })

  it('aborts an in-flight /verify request on Cancel click and refreshes git-status on ok', async () => {
    let gitStatusCalls = 0
    let verifySignal: AbortSignal | undefined
    let resolveVerify: ((res: HttpResponse<never>) => void) | undefined
    let mode: 'hang' | 'ok' = 'hang'

    const provider: ChatProvider = {
      name: 'stub',
      sendMessage: async (_msg, _config, onEvent) => {
        await new Promise((resolve) => setTimeout(resolve, 0))
        onEvent({
          type: 'verification_pending',
          changedPaths: ['src/index.ts'],
          integrationMode: false,
        } as unknown as ChatStreamEvent)
        onEvent({ type: 'done' })
      },
      abort: () => {},
      clearHistory: async () => {},
      loadHistory: async () => [],
    }

    const reject = (): Promise<never> => Promise.reject(new Error('http disabled in test'))
    const http: HttpClient = {
      baseURL: '',
      defaultHeaders: {},
      request: reject,
      get: async (url) => {
        if (url === `/projects/${PROJECT_ID}`) {
          return responseOf({ settings: { autoCheckSeconds: 3 } })
        }
        if (url === `/projects/${PROJECT_ID}/git-status`) {
          gitStatusCalls++
          return responseOf({ files: [{ path: 'src/index.ts', status: 'M' }] })
        }
        return reject()
      },
      post: async (url: string, _data?: unknown, config?: RequestConfig) => {
        if (url === `/projects/${PROJECT_ID}/verify`) {
          verifySignal = config?.signal
          if (mode === 'hang') {
            return new Promise<HttpResponse<never>>((resolve) => {
              resolveVerify = resolve
            })
          }
          return responseOf({ status: 'ok' })
        }
        return reject()
      },
      put: reject,
      patch: async () => responseOf({}),
      delete: reject,
      addRequestInterceptor: () => () => {},
      addResponseInterceptor: () => () => {},
      addErrorInterceptor: () => () => {},
      setAuthToken: () => {},
      getAuthToken: () => null,
      onAuthError: () => () => {},
    }

    const container = mountPanel(http, provider, { deferVerification: true })
    await vi.waitFor(() => {
      expect(container.querySelector('[data-mol-chat-input]')).not.toBeNull()
    })

    // First run: start verify, then click Cancel -> aborts controller and hides banner.
    submitText(container, 'turn 1')
    const checkNowBtn = await vi.waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>('[data-mol-id="chat-autocheck-now"]')
      expect(btn).not.toBeNull()
      return btn as HTMLButtonElement
    })
    checkNowBtn.click()

    await vi.waitFor(() => {
      expect(
        container.querySelector('[data-mol-id="chat-autocheck-banner"]')?.textContent,
      ).toContain('Checking code (lint and typecheck)...')
      expect(verifySignal).toBeDefined()
    })

    container.querySelector<HTMLButtonElement>('[data-mol-id="chat-autocheck-cancel"]')?.click()
    expect(verifySignal?.aborted).toBe(true)
    await vi.waitFor(() => {
      expect(container.querySelector('[data-mol-id="chat-autocheck-banner"]')).toBeNull()
    })
    // Resolving the aborted promise afterward must stay a no-op.
    resolveVerify?.(responseOf({ status: 'error', output: 'stale' }))

    // Second run: /verify resolves ok -> refreshes pending files.
    mode = 'ok'
    const callsBefore = gitStatusCalls
    submitText(container, 'turn 2')
    const checkNowBtn2 = await vi.waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>('[data-mol-id="chat-autocheck-now"]')
      expect(btn).not.toBeNull()
      return btn as HTMLButtonElement
    })
    checkNowBtn2.click()

    await vi.waitFor(() => {
      expect(container.querySelector('[data-mol-id="chat-autocheck-banner"]')).toBeNull()
      expect(gitStatusCalls).toBeGreaterThan(callsBefore)
    })
  })

  it(
    'holds auto-commit while auto-check is counting down and releases it after verify completes',
    { timeout: 15_000 },
    async () => {
      const commitSpy = vi.fn<
        (url: string, data?: unknown, config?: RequestConfig) => Promise<HttpResponse<never>>
      >(async () => responseOf({ ok: true, committed: true, message: 'auto', files: ['a.ts'] }))

      const provider: ChatProvider = {
        name: 'stub',
        sendMessage: async (_msg, _config, onEvent) => {
          await new Promise((resolve) => setTimeout(resolve, 0))
          onEvent({
            type: 'verification_pending',
            changedPaths: ['a.ts'],
            integrationMode: false,
          } as unknown as ChatStreamEvent)
          onEvent({ type: 'done' })
        },
        abort: () => {},
        clearHistory: async () => {},
        loadHistory: async () => [],
      }

      const reject = (): Promise<never> => Promise.reject(new Error('http disabled in test'))
      const http: HttpClient = {
        baseURL: '',
        defaultHeaders: {},
        request: reject,
        get: async (url) => {
          if (url === `/projects/${PROJECT_ID}`) {
            return responseOf({ settings: { autoCommitSeconds: 1, autoCheckSeconds: 5 } })
          }
          if (url === `/projects/${PROJECT_ID}/git-status`) {
            return responseOf({ files: [{ path: 'a.ts', status: 'M' }] })
          }
          return reject()
        },
        post: async (url, data, config) => {
          if (url === `/projects/${PROJECT_ID}/verify`) return responseOf({ status: 'ok' })
          return commitSpy(url, data, config)
        },
        put: reject,
        patch: async () => responseOf({}),
        delete: reject,
        addRequestInterceptor: () => () => {},
        addResponseInterceptor: () => () => {},
        addErrorInterceptor: () => () => {},
        setAuthToken: () => {},
        getAuthToken: () => null,
        onAuthError: () => () => {},
      }

      const [tick, setTick] = createSignal(0)
      mounted.dispose?.()
      document.body.innerHTML = ''
      const container = document.createElement('div')
      document.body.appendChild(container)
      mounted.dispose = render(
        () => (
          <ThemeContext.Provider value={buildThemeProvider()}>
            <HttpContext.Provider value={http}>
              <ChatContext.Provider value={provider}>
                <ChatPanel projectId={PROJECT_ID} deferVerification gitStatusTick={tick()} />
              </ChatContext.Provider>
            </HttpContext.Provider>
          </ThemeContext.Provider>
        ),
        container,
      )

      await vi.waitFor(() => {
        expect(container.querySelector('[data-mol-chat-input]')).not.toBeNull()
      })

      submitText(container, 'make edit')
      await vi.waitFor(() => {
        expect(container.querySelector('[data-mol-id="chat-autocheck-banner"]')).not.toBeNull()
      })
      setTick(1)

      // Auto-commit badge is disabled while auto-check is active.
      const badge = await vi.waitFor(() => {
        const btn = container.querySelector<HTMLButtonElement>(
          '[data-mol-id="chat-autocommit-badge"]',
        )
        expect(btn).not.toBeNull()
        return btn as HTMLButtonElement
      })
      expect(badge.disabled).toBe(true)

      await new Promise((resolve) => setTimeout(resolve, 1500))
      expect(commitSpy).not.toHaveBeenCalled()

      // Running Check now finishes auto-check cleanly -> auto-commit unholds and fires.
      container.querySelector<HTMLButtonElement>('[data-mol-id="chat-autocheck-now"]')?.click()

      await vi.waitFor(
        () => {
          expect(commitSpy).toHaveBeenCalledWith(
            `/projects/${PROJECT_ID}/commit`,
            undefined,
            undefined,
          )
        },
        { timeout: 5000 },
      )
    },
  )

  it('does not arm on verification_pending for read-only viewers (canEdit === false)', async () => {
    let pushHandler: ((conversationId: string, event: ChatStreamEvent) => void) | null = null
    const provider: ChatProvider = {
      name: 'stub',
      sendMessage: async () => {},
      abort: () => {},
      clearHistory: async () => {},
      loadHistory: async () => [],
    }
    const reject = (): Promise<never> => Promise.reject(new Error('http disabled in test'))
    const http: HttpClient = {
      baseURL: '',
      defaultHeaders: {},
      request: reject,
      get: async (url) => {
        if (url === `/projects/${PROJECT_ID}`) {
          return responseOf({ settings: { autoCheckSeconds: 3 } })
        }
        return reject()
      },
      post: reject,
      put: reject,
      patch: reject,
      delete: reject,
      addRequestInterceptor: () => () => {},
      addResponseInterceptor: () => () => {},
      addErrorInterceptor: () => () => {},
      setAuthToken: () => {},
      getAuthToken: () => null,
      onAuthError: () => () => {},
    }

    const container = mountPanel(http, provider, {
      canEdit: false,
      conversationId: 'conv-ro',
      onRegisterPushHandler: (handler) => {
        pushHandler = handler
      },
    })

    await vi.waitFor(() => {
      expect(pushHandler).not.toBeNull()
    })

    pushHandler!('conv-ro', {
      type: 'verification_pending',
      changedPaths: ['src/a.ts'],
      integrationMode: false,
    } as unknown as ChatStreamEvent)

    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(container.querySelector('[data-mol-id="chat-autocheck-banner"]')).toBeNull()
  })

  it(
    'ticks down on the 1s interval to running, and aborts an in-flight /verify when a new turn starts',
    { timeout: 10_000 },
    async () => {
      let verifySignal: AbortSignal | undefined
      let turnCount = 0
      const provider: ChatProvider = {
        name: 'stub',
        sendMessage: async (_msg, _config, onEvent) => {
          turnCount++
          await new Promise((resolve) => setTimeout(resolve, 0))
          if (turnCount === 1) {
            onEvent({
              type: 'verification_pending',
              changedPaths: ['src/tick.ts'],
              integrationMode: false,
            } as unknown as ChatStreamEvent)
          }
          onEvent({ type: 'done' })
        },
        abort: () => {},
        clearHistory: async () => {},
        loadHistory: async () => [],
      }

      const reject = (): Promise<never> => Promise.reject(new Error('http disabled in test'))
      const http: HttpClient = {
        baseURL: '',
        defaultHeaders: {},
        request: reject,
        get: async (url) => {
          if (url === `/projects/${PROJECT_ID}`) {
            return responseOf({ settings: { autoCheckSeconds: 1 } })
          }
          return reject()
        },
        post: async (url, _data, config) => {
          if (url === `/projects/${PROJECT_ID}/verify`) {
            verifySignal = config?.signal
            return new Promise<HttpResponse<never>>(() => {})
          }
          return reject()
        },
        put: reject,
        patch: async () => responseOf({}),
        delete: reject,
        addRequestInterceptor: () => () => {},
        addResponseInterceptor: () => () => {},
        addErrorInterceptor: () => () => {},
        setAuthToken: () => {},
        getAuthToken: () => null,
        onAuthError: () => () => {},
      }

      const container = mountPanel(http, provider, { deferVerification: true })
      await vi.waitFor(() => {
        expect(container.querySelector('[data-mol-chat-input]')).not.toBeNull()
      })

      submitText(container, 'first turn')

      // Hydrated 1s delay ticks automatically into running and issues POST /verify.
      await vi.waitFor(
        () => {
          expect(verifySignal).toBeDefined()
          expect(
            container.querySelector('[data-mol-id="chat-autocheck-banner"]')?.textContent,
          ).toContain('Checking code (lint and typecheck)...')
        },
        { timeout: 4000 },
      )
      expect(verifySignal?.aborted).toBe(false)

      // Starting a new turn flips isLoading -> true, cancelling auto-check and aborting /verify.
      submitText(container, 'follow-up message')
      await vi.waitFor(() => {
        expect(verifySignal?.aborted).toBe(true)
        expect(container.querySelector('[data-mol-id="chat-autocheck-banner"]')).toBeNull()
      })
    },
  )

  it('handles /autocheck command, prefill, debounced PATCH persistence, modelSelectionSignal re-hydration, and /settings display', async () => {
    const patches: Array<{ url: string; data: unknown }> = []
    let serverAutoCheckSeconds = 15

    const provider: ChatProvider = {
      name: 'stub',
      sendMessage: async () => {},
      abort: () => {},
      clearHistory: async () => {},
      loadHistory: async () => [],
    }
    const reject = (): Promise<never> => Promise.reject(new Error('http disabled in test'))
    const http: HttpClient = {
      baseURL: '',
      defaultHeaders: {},
      request: reject,
      get: async (url) => {
        if (url === `/projects/${PROJECT_ID}`) {
          return responseOf({ settings: { autoCheckSeconds: serverAutoCheckSeconds } })
        }
        return reject()
      },
      post: reject,
      put: reject,
      patch: async (url, data) => {
        patches.push({ url, data })
        return responseOf({})
      },
      delete: reject,
      addRequestInterceptor: () => () => {},
      addResponseInterceptor: () => () => {},
      addErrorInterceptor: () => () => {},
      setAuthToken: () => {},
      getAuthToken: () => null,
      onAuthError: () => () => {},
    }

    const [modelSignal, setModelSignal] = createSignal(0)
    mounted.dispose?.()
    document.body.innerHTML = ''
    const host = document.createElement('div')
    document.body.appendChild(host)
    mounted.dispose = render(
      () => (
        <ThemeContext.Provider value={buildThemeProvider()}>
          <HttpContext.Provider value={http}>
            <ChatContext.Provider value={provider}>
              <ChatPanel projectId={PROJECT_ID} modelSelectionSignal={modelSignal()} />
            </ChatContext.Provider>
          </HttpContext.Provider>
        </ThemeContext.Provider>
      ),
      host,
    )
    const container = host.ownerDocument.body

    await vi.waitFor(() => {
      expect(container.querySelector('[data-mol-chat-input]')).not.toBeNull()
    })

    // Open /settings to verify hydrated autoCheck row and its edit prefill.
    submitText(container, '/settings')
    await vi.waitFor(() => {
      const row = container.querySelector('[data-mol-id="setting-row-autoCheck"]')
      expect(row?.textContent).toContain('After 15s')
    })

    // Clicking the autoCheck Edit button prefills '/autocheck '.
    container.querySelector<HTMLButtonElement>('[data-mol-id="setting-edit-autoCheck"]')?.click()
    const input = container.querySelector<HTMLTextAreaElement>('[data-mol-chat-input]')!
    expect(input.value).toBe('/autocheck ')

    // Submitting bare '/autocheck ' (trailing space closes command menu) prints usage without patching.
    submitText(container, '/autocheck ')
    await vi.waitFor(() => {
      expect(container.textContent).toContain('Usage: /autocheck <seconds>')
    })

    // Selecting '/autocheck' from the command menu also prefills '/autocheck '.
    submitText(container, '/autocheck')
    expect(input.value).toBe('/autocheck ')

    // /autocheck 20 updates delay, shows confirmation card, and debounce-PATCHes.
    submitText(container, '/autocheck 20')
    await vi.waitFor(() => {
      expect(container.textContent).toContain('Auto-check delay set to 20s after edits.')
    })
    await vi.waitFor(
      () => {
        expect(patches).toContainEqual({
          url: `/projects/${PROJECT_ID}`,
          data: { settings: { autoCheckSeconds: 20 } },
        })
      },
      { timeout: 2000 },
    )

    // /autocheck 0 sets immediate mode, updates /settings to Immediate, and PATCHes 0.
    submitText(container, '/autocheck 0')
    await vi.waitFor(() => {
      expect(container.textContent).toContain(
        'Auto-check delay set to 0s: lint and typecheck will run immediately after edits.',
      )
    })
    await vi.waitFor(
      () => {
        expect(patches).toContainEqual({
          url: `/projects/${PROJECT_ID}`,
          data: { settings: { autoCheckSeconds: 0 } },
        })
      },
      { timeout: 2000 },
    )

    submitText(container, '/settings')
    await vi.waitFor(() => {
      const row = container.querySelector('[data-mol-id="setting-row-autoCheck"]')
      expect(row?.textContent).toContain('Immediate')
    })

    // modelSelectionSignal re-hydrates autoCheckSeconds without emitting a redundant PATCH.
    const patchCountBeforeSignal = patches.length
    serverAutoCheckSeconds = 9
    setModelSignal(1)
    await vi.waitFor(() => {
      const row = container.querySelector('[data-mol-id="setting-row-autoCheck"]')
      expect(row?.textContent).toContain('After 9s')
    })
    await new Promise((resolve) => setTimeout(resolve, 650))
    expect(patches.length).toBe(patchCountBeforeSignal)
  })

  it(
    'gates auto-commit on verification success and renders a cancelable auto-commit button when armed',
    { timeout: 15_000 },
    async () => {
      const commitSpy = vi.fn<
        (url: string, data?: unknown, config?: RequestConfig) => Promise<HttpResponse<never>>
      >(async () => responseOf({ ok: true, committed: true, message: 'auto', files: ['a.ts'] }))
      let verifyResponse: { status: 'ok' | 'error' | 'skipped'; output?: string } = {
        status: 'error',
        output: 'Lint failed',
      }
      let nextTurnEvents: ChatStreamEvent[] = []

      const provider: ChatProvider = {
        name: 'stub',
        sendMessage: async (_msg, _config, onEvent) => {
          await new Promise((resolve) => setTimeout(resolve, 0))
          for (const ev of nextTurnEvents) {
            onEvent(ev)
          }
          onEvent({ type: 'done' })
        },
        abort: () => {},
        clearHistory: async () => {},
        loadHistory: async () => [],
      }

      const reject = (): Promise<never> => Promise.reject(new Error('http disabled in test'))
      const http: HttpClient = {
        baseURL: '',
        defaultHeaders: {},
        request: reject,
        get: async (url) => {
          if (url === `/projects/${PROJECT_ID}`) {
            return responseOf({ settings: { autoCommitSeconds: 2, autoCheckSeconds: 5 } })
          }
          if (url === `/projects/${PROJECT_ID}/git-status`) {
            return responseOf({ files: [{ path: 'a.ts', status: 'M' }] })
          }
          return reject()
        },
        post: async (url, data, config) => {
          if (url === `/projects/${PROJECT_ID}/verify`) return responseOf(verifyResponse)
          return commitSpy(url, data, config)
        },
        put: reject,
        patch: async () => responseOf({}),
        delete: reject,
        addRequestInterceptor: () => () => {},
        addResponseInterceptor: () => () => {},
        addErrorInterceptor: () => () => {},
        setAuthToken: () => {},
        getAuthToken: () => null,
        onAuthError: () => () => {},
      }

      const [tick, setTick] = createSignal(0)
      mounted.dispose?.()
      document.body.innerHTML = ''
      const host = document.createElement('div')
      document.body.appendChild(host)
      mounted.dispose = render(
        () => (
          <ThemeContext.Provider value={buildThemeProvider()}>
            <HttpContext.Provider value={http}>
              <ChatContext.Provider value={provider}>
                <ChatPanel projectId={PROJECT_ID} deferVerification gitStatusTick={tick()} />
              </ChatContext.Provider>
            </HttpContext.Provider>
          </ThemeContext.Provider>
        ),
        host,
      )
      const container = host.ownerDocument.body

      await vi.waitFor(() => {
        expect(container.querySelector('[data-mol-chat-input]')).not.toBeNull()
      })

      // 1. Arm auto-commit via gitStatusTick, then cancel auto-check -> cancels auto-commit too.
      nextTurnEvents = [
        {
          type: 'verification_pending',
          changedPaths: ['a.ts'],
          integrationMode: false,
        } as unknown as ChatStreamEvent,
      ]
      submitText(container, 'turn 1')
      await vi.waitFor(() => {
        expect(container.querySelector('[data-mol-id="chat-autocheck-banner"]')).not.toBeNull()
      })
      setTick(1)
      await vi.waitFor(() => {
        expect(container.querySelector('[data-mol-id="chat-autocommit-badge"]')).not.toBeNull()
      })
      // Cancel button must NOT appear while autoCommitHeld (auto-check is active).
      expect(container.querySelector('[data-mol-id="chat-autocommit-cancel"]')).toBeNull()

      container.querySelector<HTMLButtonElement>('[data-mol-id="chat-autocheck-cancel"]')?.click()
      await vi.waitFor(() => {
        expect(container.querySelector('[data-mol-id="chat-autocheck-banner"]')).toBeNull()
      })
      // Cancelling auto-check cancelled auto-commit, so cancel button stays absent and commit never fires.
      expect(container.querySelector('[data-mol-id="chat-autocommit-cancel"]')).toBeNull()
      await new Promise((resolve) => setTimeout(resolve, 2300))
      expect(commitSpy).not.toHaveBeenCalled()

      // 2. /verify returns error -> auto-commit stays cancelled (not armed).
      verifyResponse = { status: 'error', output: 'Lint failed' }
      submitText(container, 'turn 2')
      const checkNow1 = await vi.waitFor(() => {
        const btn = container.querySelector<HTMLButtonElement>('[data-mol-id="chat-autocheck-now"]')
        expect(btn).not.toBeNull()
        return btn as HTMLButtonElement
      })
      checkNow1.click()
      await vi.waitFor(() => {
        expect(container.querySelector('[data-mol-id="chat-autofix-cancel"]')).not.toBeNull()
      })
      // Cancel auto-fix so it doesn't hold auto-commit; auto-commit was already cancelled.
      container.querySelector<HTMLButtonElement>('[data-mol-id="chat-autofix-cancel"]')?.click()
      expect(container.querySelector('[data-mol-id="chat-autocommit-cancel"]')).toBeNull()

      // 3. /verify returns skipped -> resets (arms) auto-commit, showing cancel button; clicking Cancel disarms without committing.
      verifyResponse = { status: 'skipped' }
      submitText(container, 'turn 3')
      const checkNow2 = await vi.waitFor(() => {
        const btn = container.querySelector<HTMLButtonElement>('[data-mol-id="chat-autocheck-now"]')
        expect(btn).not.toBeNull()
        return btn as HTMLButtonElement
      })
      checkNow2.click()

      const cancelAutoCommitBtn = await vi.waitFor(() => {
        const btn = container.querySelector<HTMLButtonElement>(
          '[data-mol-id="chat-autocommit-cancel"]',
        )
        expect(btn).not.toBeNull()
        return btn as HTMLButtonElement
      })
      expect(cancelAutoCommitBtn.getAttribute('aria-label')).toBe('Cancel auto-commit')
      expect(cancelAutoCommitBtn.textContent).toBe('Cancel')
      cancelAutoCommitBtn.click()

      await vi.waitFor(() => {
        expect(container.querySelector('[data-mol-id="chat-autocommit-cancel"]')).toBeNull()
      })
      await new Promise((resolve) => setTimeout(resolve, 2300))
      expect(commitSpy).not.toHaveBeenCalled()

      // 4. Stream verification_result error cancels auto-commit; verification_result ok arms it and commits.
      nextTurnEvents = [
        {
          type: 'verification_result',
          status: 'ok',
        } as unknown as ChatStreamEvent,
      ]
      submitText(container, 'turn 4')
      await vi.waitFor(() => {
        expect(container.querySelector('[data-mol-id="chat-autocommit-cancel"]')).not.toBeNull()
      })
      await vi.waitFor(
        () => {
          expect(commitSpy).toHaveBeenCalledWith(
            `/projects/${PROJECT_ID}/commit`,
            undefined,
            undefined,
          )
        },
        { timeout: 5000 },
      )
    },
  )
})
