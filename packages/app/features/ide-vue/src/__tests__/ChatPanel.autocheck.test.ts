// @vitest-environment jsdom
/**
 * Deferred post-response auto-check countdown (`chat:auto-check`) in `ChatPanel`.
 *
 * Covers `deferVerification=1` endpoint wiring, `autoCheckSeconds` hydration
 * from project settings, arming on `verification_pending`, 1s countdown ticks,
 * pause on composer input, Pause / Resume / Check now / Cancel controls,
 * cancellation and `AbortController` abort on a new turn or Cancel, holding
 * auto-commit while active, and calling `POST /projects/:id/verify` to feed
 * error/ok outcomes into `autoFix` and refresh pending files.
 *
 * @module
 */

import '@molecule/app-framework-conformance/ui/setup'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'

import type { ChatConfig, ChatMessage, ChatProvider, ChatStreamEvent } from '@molecule/app-ai-chat'
import type { HttpClient, HttpResponse, RequestConfig } from '@molecule/app-http'
import { createSimpleI18nProvider, setProvider } from '@molecule/app-i18n'
import { setIconSet } from '@molecule/app-icons'
import { setClassMap } from '@molecule/app-ui'
import { classMap } from '@molecule/app-ui-tailwind'
import { resetChatStoresForTests } from '@molecule/app-vue/chat'

import {
  buildRejectingHttpClient,
  makeStorage,
  mountPanel,
  type PanelMount,
  responseOf,
  submit,
} from './chat-panel-harness.js'

const PROJECT_ID = 'proj-autocheck'
const BANNER = '[data-mol-id="chat-autocheck-banner"]'
const BTN_NOW = '[data-mol-id="chat-autocheck-now"]'
const BTN_PAUSE = '[data-mol-id="chat-autocheck-pause"]'
const BTN_RESUME = '[data-mol-id="chat-autocheck-resume"]'
const BTN_CANCEL = '[data-mol-id="chat-autocheck-cancel"]'
const BTN_AUTOCOMMIT_CANCEL = '[data-mol-id="chat-autocommit-cancel"]'
const AUTOFIX_PAUSE = '[data-mol-id="chat-autofix-pause"]'

let mounted: PanelMount | null = null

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
  mounted?.unmount()
  mounted = null
  document.body.innerHTML = ''
  resetChatStoresForTests()
  setProvider(createSimpleI18nProvider())
  vi.useRealTimers()
})

/**
 * Clicks a selector inside the mounted container and flushes Vue updates.
 *
 * @param container - The mounted root container.
 * @param selector - The CSS selector to click.
 * @returns A promise settled after the render flush.
 */
async function click(container: HTMLElement, selector: string): Promise<void> {
  const el = container.querySelector<HTMLElement>(selector)
  expect(el, `${selector} should render`).not.toBeNull()
  el?.click()
  await nextTick()
}

describe('ChatPanel deferred auto-check', () => {
  it('appends deferVerification=1 to the chat endpoint when enabled (with or without conversationId)', async () => {
    const seenEndpoints: string[] = []
    const provider: ChatProvider = {
      name: 'stub',
      sendMessage: async (_message, config): Promise<void> => {
        seenEndpoints.push(config.endpoint)
      },
      abort: (): void => {},
      clearHistory: async (): Promise<void> => {},
      loadHistory: async (config: ChatConfig): Promise<ChatMessage[]> => {
        seenEndpoints.push(config.endpoint)
        return []
      },
    }

    mounted = mountPanel({
      http: buildRejectingHttpClient(),
      chat: provider,
      projectId: PROJECT_ID,
      props: { deferVerification: true, conversationId: null },
    })
    await vi.waitFor(() => {
      expect(seenEndpoints).toContain(`/projects/${PROJECT_ID}/chat?deferVerification=1`)
    })

    mounted.unmount()
    seenEndpoints.length = 0

    mounted = mountPanel({
      http: buildRejectingHttpClient(),
      chat: provider,
      projectId: PROJECT_ID,
      props: { deferVerification: true, conversationId: 'conv-42' },
    })
    await vi.waitFor(() => {
      expect(seenEndpoints).toContain(
        `/projects/${PROJECT_ID}/chat?conversationId=conv-42&deferVerification=1`,
      )
    })

    mounted.unmount()
    seenEndpoints.length = 0

    mounted = mountPanel({
      http: buildRejectingHttpClient(),
      chat: provider,
      projectId: PROJECT_ID,
      props: { deferVerification: false, conversationId: 'conv-42' },
    })
    await vi.waitFor(() => {
      expect(seenEndpoints).toContain(`/projects/${PROJECT_ID}/chat?conversationId=conv-42`)
    })
  })

  it('hydrates autoCheckSeconds, counts down on verification_pending, posts /verify, and feeds errors into autoFix', async () => {
    vi.useFakeTimers()

    const verifyCalls: { url: string; data: unknown; config?: RequestConfig }[] = []
    const provider: ChatProvider = {
      name: 'stub',
      sendMessage: async (_message, _config, onEvent): Promise<void> => {
        onEvent({
          type: 'verification_pending',
          changedPaths: ['src/app.ts'],
          integrationMode: true,
          conversationId: 'conv-1',
        } as unknown as ChatStreamEvent)
        onEvent({ type: 'done' })
      },
      abort: (): void => {},
      clearHistory: async (): Promise<void> => {},
      loadHistory: async (): Promise<ChatMessage[]> => [],
    }

    const base = buildRejectingHttpClient()
    const http: HttpClient = {
      ...base,
      get: async (url: string): Promise<HttpResponse<never>> => {
        if (url === `/projects/${PROJECT_ID}`) {
          return responseOf({ settings: { autoCheckSeconds: 2 } })
        }
        return base.get(url)
      },
      post: async (
        url: string,
        data?: unknown,
        config?: RequestConfig,
      ): Promise<HttpResponse<never>> => {
        verifyCalls.push({ url, data, config })
        return responseOf({
          status: 'error',
          output: 'src/app.ts(1,1): error TS2304: Cannot find name "x"',
          categories: ['type'],
          changedPaths: ['src/app.ts'],
        })
      },
    }

    mounted = mountPanel({
      http,
      chat: provider,
      projectId: PROJECT_ID,
      props: { deferVerification: true },
    })
    // Let mount settings fetch settle.
    await vi.advanceTimersByTimeAsync(0)
    await nextTick()

    submit(mounted.container, 'edit app')
    await vi.advanceTimersByTimeAsync(0)
    await nextTick()

    const banner = mounted.container.querySelector<HTMLElement>(BANNER)
    expect(banner, 'auto-check banner must render').not.toBeNull()
    expect(banner?.style.flexWrap).toBe('nowrap')
    const labelSpan = banner?.querySelector<HTMLElement>('span')
    expect(labelSpan?.style.whiteSpace).toBe('nowrap')
    expect(labelSpan?.style.textOverflow).toBe('ellipsis')
    expect(banner?.textContent).toContain('Checking code in 2s...')
    expect(banner?.textContent).not.toContain('\u2014')

    await vi.advanceTimersByTimeAsync(1000)
    await nextTick()
    expect(mounted.container.querySelector(BANNER)?.textContent).toContain('Checking code in 1s...')

    // Final tick transitions to running -> POST /verify -> feeds error into autoFix.
    await vi.advanceTimersByTimeAsync(1000)
    await nextTick()

    expect(verifyCalls).toHaveLength(1)
    expect(verifyCalls[0]?.url).toBe(`/projects/${PROJECT_ID}/verify`)
    expect(verifyCalls[0]?.data).toEqual({
      changedPaths: ['src/app.ts'],
      integrationMode: true,
      conversationId: 'conv-1',
    })
    expect(verifyCalls[0]?.config?.signal).toBeInstanceOf(AbortSignal)

    // Auto-check banner clears and auto-fix countdown arms.
    expect(mounted.container.querySelector(BANNER)).toBeNull()
    expect(mounted.container.querySelector(AUTOFIX_PAUSE)).not.toBeNull()
  })

  it('pauses on composer input, resumes, runs immediately on Check now, and refreshes pending files on ok', async () => {
    vi.useFakeTimers()

    let gitStatusCalls = 0
    const provider: ChatProvider = {
      name: 'stub',
      sendMessage: async (_message, _config, onEvent): Promise<void> => {
        onEvent({
          type: 'verification_pending',
          changedPaths: ['src/index.ts'],
        } as unknown as ChatStreamEvent)
        onEvent({ type: 'done' })
      },
      abort: (): void => {},
      clearHistory: async (): Promise<void> => {},
      loadHistory: async (): Promise<ChatMessage[]> => [],
    }

    const base = buildRejectingHttpClient()
    const http: HttpClient = {
      ...base,
      get: async (url: string): Promise<HttpResponse<never>> => {
        if (url === `/projects/${PROJECT_ID}`) {
          return responseOf({ settings: { autoCheckSeconds: 4 } })
        }
        if (url === `/projects/${PROJECT_ID}/git-status`) {
          gitStatusCalls += 1
          return responseOf({ files: [{ path: 'src/index.ts', status: 'M' }] })
        }
        return base.get(url)
      },
      post: async (url: string): Promise<HttpResponse<never>> => {
        if (url === `/projects/${PROJECT_ID}/verify`) {
          return responseOf({ status: 'ok' })
        }
        return base.post(url)
      },
    }

    mounted = mountPanel({
      http,
      chat: provider,
      projectId: PROJECT_ID,
      props: { deferVerification: true },
    })
    await vi.advanceTimersByTimeAsync(0)
    await nextTick()

    submit(mounted.container, 'update index')
    await vi.advanceTimersByTimeAsync(0)
    await nextTick()
    expect(mounted.container.querySelector(BANNER)?.textContent).toContain('Checking code in 4s...')

    // Typing in the composer pauses the countdown.
    const input = mounted.container.querySelector<HTMLTextAreaElement>('[data-mol-chat-input]')
    expect(input).not.toBeNull()
    if (input) {
      input.value = 'wait'
      input.dispatchEvent(new Event('input', { bubbles: true }))
    }
    await nextTick()
    expect(mounted.container.querySelector(BANNER)?.textContent).toContain('Auto-check paused')
    expect(mounted.container.querySelector(BTN_RESUME)).not.toBeNull()

    // Does not advance while paused.
    await vi.advanceTimersByTimeAsync(3000)
    await nextTick()
    expect(mounted.container.querySelector(BANNER)?.textContent).toContain('Auto-check paused')

    // Resume restarts ticking.
    await click(mounted.container, BTN_RESUME)
    expect(mounted.container.querySelector(BTN_PAUSE)).not.toBeNull()

    const gitCallsBefore = gitStatusCalls
    // Check now runs verify immediately and refreshes pending files on ok.
    await click(mounted.container, BTN_NOW)
    await vi.advanceTimersByTimeAsync(0)
    await nextTick()

    expect(mounted.container.querySelector(BANNER)).toBeNull()
    expect(gitStatusCalls).toBeGreaterThan(gitCallsBefore)
  })

  it('aborts an in-flight /verify request on Cancel and on starting a new turn', async () => {
    vi.useFakeTimers()

    const signals: AbortSignal[] = []
    let turnCount = 0
    let releaseSecondTurn: (() => void) | null = null
    const provider: ChatProvider = {
      name: 'stub',
      sendMessage: async (_message, _config, onEvent): Promise<void> => {
        turnCount += 1
        if (turnCount === 1) {
          onEvent({
            type: 'verification_pending',
            changedPaths: ['src/a.ts'],
          } as unknown as ChatStreamEvent)
          onEvent({ type: 'done' })
          return
        }
        if (turnCount === 2) {
          onEvent({
            type: 'verification_pending',
            changedPaths: ['src/b.ts'],
          } as unknown as ChatStreamEvent)
          onEvent({ type: 'done' })
          return
        }
        await new Promise<void>((resolve) => {
          releaseSecondTurn = resolve
        })
        onEvent({ type: 'done' })
      },
      abort: (): void => {},
      clearHistory: async (): Promise<void> => {},
      loadHistory: async (): Promise<ChatMessage[]> => [],
    }

    const base = buildRejectingHttpClient()
    const http: HttpClient = {
      ...base,
      get: async (url: string): Promise<HttpResponse<never>> => {
        if (url === `/projects/${PROJECT_ID}`) {
          return responseOf({ settings: { autoCheckSeconds: 3 } })
        }
        return base.get(url)
      },
      post: async (
        url: string,
        _data?: unknown,
        config?: RequestConfig,
      ): Promise<HttpResponse<never>> => {
        if (url === `/projects/${PROJECT_ID}/verify`) {
          if (config?.signal) signals.push(config.signal)
          return new Promise<HttpResponse<never>>((_resolve, reject) => {
            config?.signal?.addEventListener('abort', () => {
              reject(new DOMException('Aborted', 'AbortError'))
            })
          })
        }
        return base.post(url)
      },
    }

    mounted = mountPanel({
      http,
      chat: provider,
      projectId: PROJECT_ID,
      props: { deferVerification: true },
    })
    await vi.advanceTimersByTimeAsync(0)
    await nextTick()

    // Turn 1: trigger Check now, then click Cancel while running.
    submit(mounted.container, 'first')
    await vi.advanceTimersByTimeAsync(0)
    await nextTick()
    await click(mounted.container, BTN_NOW)
    await nextTick()
    expect(mounted.container.querySelector(BANNER)?.textContent).toContain(
      'Checking code (lint and typecheck)...',
    )
    expect(signals).toHaveLength(1)
    expect(signals[0]?.aborted).toBe(false)

    await click(mounted.container, BTN_CANCEL)
    expect(signals[0]?.aborted).toBe(true)
    expect(mounted.container.querySelector(BANNER)).toBeNull()

    // Turn 2: start running, then submit a new message (isLoading -> true) to abort it.
    submit(mounted.container, 'second')
    await vi.advanceTimersByTimeAsync(0)
    await nextTick()
    await click(mounted.container, BTN_NOW)
    await nextTick()
    expect(signals).toHaveLength(2)
    expect(signals[1]?.aborted).toBe(false)

    submit(mounted.container, 'third')
    await vi.advanceTimersByTimeAsync(0)
    await nextTick()
    expect(signals[1]?.aborted).toBe(true)
    expect(mounted.container.querySelector(BANNER)).toBeNull()

    releaseSecondTurn?.()
    await vi.advanceTimersByTimeAsync(0)
  })

  it('holds auto-commit while auto-check is active and ignores verification_pending for viewers', async () => {
    vi.useFakeTimers()

    let commitCalls = 0
    let resolveVerify: ((res: HttpResponse<never>) => void) | null = null
    const provider: ChatProvider = {
      name: 'stub',
      sendMessage: async (_message, _config, onEvent): Promise<void> => {
        onEvent({
          type: 'verification_pending',
          changedPaths: ['src/x.ts'],
        } as unknown as ChatStreamEvent)
        onEvent({ type: 'done' })
      },
      abort: (): void => {},
      clearHistory: async (): Promise<void> => {},
      loadHistory: async (): Promise<ChatMessage[]> => [],
    }

    const base = buildRejectingHttpClient()
    const http: HttpClient = {
      ...base,
      get: async (url: string): Promise<HttpResponse<never>> => {
        if (url === `/projects/${PROJECT_ID}`) {
          return responseOf({ settings: { autoCheckSeconds: 2, autoCommitSeconds: 1 } })
        }
        if (url === `/projects/${PROJECT_ID}/git-status`) {
          return responseOf({ files: [{ path: 'src/x.ts', status: 'M' }] })
        }
        return base.get(url)
      },
      post: async (url: string): Promise<HttpResponse<never>> => {
        if (url === `/projects/${PROJECT_ID}/verify`) {
          return new Promise<HttpResponse<never>>((resolve) => {
            resolveVerify = resolve
          })
        }
        if (url === `/projects/${PROJECT_ID}/commit`) {
          commitCalls += 1
          return responseOf({ ok: true, committed: true, message: 'auto', files: ['src/x.ts'] })
        }
        return base.post(url)
      },
    }

    mounted = mountPanel({
      http,
      chat: provider,
      projectId: PROJECT_ID,
      props: { deferVerification: true, gitStatusTick: 0 },
    })
    await vi.advanceTimersByTimeAsync(0)
    await nextTick()

    submit(mounted.container, 'change file')
    await vi.advanceTimersByTimeAsync(0)
    await nextTick()
    mounted.props.gitStatusTick = 1
    await nextTick()

    // While counting (2s) and then running, auto-commit (1s) must stay held.
    await vi.advanceTimersByTimeAsync(2000)
    await nextTick()
    expect(mounted.container.querySelector(BANNER)?.textContent).toContain(
      'Checking code (lint and typecheck)...',
    )
    await vi.advanceTimersByTimeAsync(3000)
    await nextTick()
    expect(commitCalls).toBe(0)

    // Once verify finishes cleanly, auto-commit resumes and commits.
    resolveVerify?.(responseOf({ status: 'ok' }))
    await vi.advanceTimersByTimeAsync(0)
    await nextTick()
    await vi.advanceTimersByTimeAsync(1000)
    await nextTick()
    expect(commitCalls).toBe(1)

    // A read-only viewer must never arm auto-check on verification_pending.
    mounted.unmount()
    let pushHandler: ((conversationId: string, event: ChatStreamEvent) => void) | null = null
    mounted = mountPanel({
      http,
      chat: provider,
      projectId: PROJECT_ID,
      props: {
        canEdit: false,
        conversationId: 'conv-view',
        onRegisterPushHandler: (handler) => {
          pushHandler = handler
        },
      },
    })
    await vi.advanceTimersByTimeAsync(0)
    await nextTick()
    pushHandler?.('conv-view', {
      type: 'verification_pending',
      changedPaths: ['src/x.ts'],
    } as unknown as ChatStreamEvent)
    await nextTick()
    expect(mounted.container.querySelector(BANNER)).toBeNull()
  })

  it('supports /autocheck command, debounced persistence, /settings display, menu prefill, and modelSelectionSignal re-hydration', async () => {
    vi.useFakeTimers()

    const patches: { url: string; data: unknown }[] = []
    let currentSettings: Record<string, unknown> = { autoCheckSeconds: 5 }
    const base = buildRejectingHttpClient()
    const http: HttpClient = {
      ...base,
      get: async (url: string): Promise<HttpResponse<never>> => {
        if (url === `/projects/${PROJECT_ID}`) {
          return responseOf({ settings: currentSettings })
        }
        return base.get(url)
      },
      patch: async (url: string, data?: unknown): Promise<HttpResponse<never>> => {
        patches.push({ url, data })
        return responseOf({})
      },
    }

    const provider: ChatProvider = {
      name: 'stub',
      sendMessage: async (): Promise<void> => {},
      abort: (): void => {},
      clearHistory: async (): Promise<void> => {},
      loadHistory: async (): Promise<ChatMessage[]> => [],
    }

    mounted = mountPanel({
      http,
      chat: provider,
      projectId: PROJECT_ID,
      props: { modelSelectionSignal: 0 },
    })
    await vi.advanceTimersByTimeAsync(0)
    await nextTick()
    // Hydrated value is not echoed back as a PATCH.
    await vi.advanceTimersByTimeAsync(600)
    expect(patches).toHaveLength(0)

    // Typing /autocheck + Enter picks it from the command menu and prefills '/autocheck '.
    submit(mounted.container, '/autocheck')
    await nextTick()
    const input = mounted.container.querySelector<HTMLTextAreaElement>('[data-mol-chat-input]')
    expect(input?.value).toBe('/autocheck ')

    // Submitting bare '/autocheck ' prints usage without patching.
    submit(mounted.container, '/autocheck ')
    await nextTick()
    expect(mounted.container.textContent).toContain('Usage: /autocheck <seconds>')
    await vi.advanceTimersByTimeAsync(600)
    expect(patches).toHaveLength(0)

    // /autocheck 15 updates state, shows enabled card, and debounce-PATCHes settings.
    submit(mounted.container, '/autocheck 15')
    await nextTick()
    expect(mounted.container.textContent).toContain('Auto-check delay set to 15s after edits.')
    await vi.advanceTimersByTimeAsync(500)
    await nextTick()
    expect(patches).toEqual([
      { url: `/projects/${PROJECT_ID}`, data: { settings: { autoCheckSeconds: 15 } } },
    ])

    // /settings shows After 15s, and clicking Edit prefills `/autocheck `.
    const settingsBtn = mounted.container.querySelector<HTMLElement>(
      '[data-mol-id="chat-settings-button"]',
    )
    expect(settingsBtn).not.toBeNull()
    settingsBtn?.click()
    await nextTick()
    await nextTick()
    const autoCheckRow = document.body.querySelector<HTMLElement>(
      '[data-mol-id="setting-row-autoCheck"]',
    )
    expect(autoCheckRow?.textContent).toContain('After 15s')

    const editBtn = document.body.querySelector<HTMLElement>(
      '[data-mol-id="setting-edit-autoCheck"]',
    )
    expect(editBtn).not.toBeNull()
    editBtn?.click()
    await nextTick()
    expect(input?.value).toBe('/autocheck ')

    // /autocheck 0 switches to immediate and patches 0.
    submit(mounted.container, '/autocheck 0')
    await nextTick()
    expect(mounted.container.textContent).toContain('Auto-check delay set to 0s')
    await vi.advanceTimersByTimeAsync(500)
    await nextTick()
    expect(patches).toHaveLength(2)
    expect(patches[1]).toEqual({
      url: `/projects/${PROJECT_ID}`,
      data: { settings: { autoCheckSeconds: 0 } },
    })

    // Re-open /settings to confirm Immediate display.
    settingsBtn?.click()
    await nextTick()
    await nextTick()
    expect(
      document.body.querySelector('[data-mol-id="setting-row-autoCheck"]')?.textContent,
    ).toContain('Immediate')

    // modelSelectionSignal re-hydrates autoCheckSeconds without echoing a PATCH.
    currentSettings = { autoCheckSeconds: 20 }
    mounted.props.modelSelectionSignal = 1
    await vi.advanceTimersByTimeAsync(0)
    await nextTick()
    await vi.advanceTimersByTimeAsync(600)
    await nextTick()
    expect(patches).toHaveLength(2)
    expect(
      document.body.querySelector('[data-mol-id="setting-row-autoCheck"]')?.textContent,
    ).toContain('After 20s')
  })

  it('cancels auto-commit on auto-check cancel, verify error, and verification_result error; arms on ok/skipped and supports cancel button', async () => {
    vi.useFakeTimers()

    let commitCalls = 0
    let verifyMode: 'error' | 'skipped' | 'throw' = 'error'
    let streamScenario: 'pending' | 'vr-error' | 'vr-ok' = 'pending'

    const provider: ChatProvider = {
      name: 'stub',
      sendMessage: async (_message, _config, onEvent): Promise<void> => {
        if (streamScenario === 'pending') {
          onEvent({
            type: 'verification_pending',
            changedPaths: ['src/x.ts'],
          } as unknown as ChatStreamEvent)
        } else if (streamScenario === 'vr-error') {
          onEvent({
            type: 'verification_result',
            status: 'error',
            output: 'lint failed',
            categories: ['lint'],
            changedPaths: ['src/x.ts'],
          } as unknown as ChatStreamEvent)
        } else {
          onEvent({
            type: 'verification_result',
            status: 'ok',
          } as unknown as ChatStreamEvent)
        }
        onEvent({ type: 'done' })
      },
      abort: (): void => {},
      clearHistory: async (): Promise<void> => {},
      loadHistory: async (): Promise<ChatMessage[]> => [],
    }

    const base = buildRejectingHttpClient()
    const http: HttpClient = {
      ...base,
      get: async (url: string): Promise<HttpResponse<never>> => {
        if (url === `/projects/${PROJECT_ID}`) {
          return responseOf({ settings: { autoCheckSeconds: 2, autoCommitSeconds: 3 } })
        }
        if (url === `/projects/${PROJECT_ID}/git-status`) {
          return responseOf({ files: [{ path: 'src/x.ts', status: 'M' }] })
        }
        return base.get(url)
      },
      post: async (url: string): Promise<HttpResponse<never>> => {
        if (url === `/projects/${PROJECT_ID}/verify`) {
          if (verifyMode === 'throw') {
            throw new Error('network down')
          }
          if (verifyMode === 'error') {
            return responseOf({
              status: 'error',
              output: 'type error',
              categories: ['type'],
              changedPaths: ['src/x.ts'],
            })
          }
          return responseOf({ status: 'skipped' })
        }
        if (url === `/projects/${PROJECT_ID}/commit`) {
          commitCalls += 1
          return responseOf({ ok: true, committed: true, message: 'auto', files: ['src/x.ts'] })
        }
        return base.post(url)
      },
    }

    mounted = mountPanel({
      http,
      chat: provider,
      projectId: PROJECT_ID,
      props: { deferVerification: true, gitStatusTick: 0 },
    })
    await vi.advanceTimersByTimeAsync(0)
    await nextTick()

    // 1. Arm auto-commit via gitStatusTick, then verification_pending cancels it; cancelling auto-check never commits.
    mounted.props.gitStatusTick = 1
    await vi.advanceTimersByTimeAsync(0)
    await nextTick()
    expect(mounted.container.querySelector(BTN_AUTOCOMMIT_CANCEL)).not.toBeNull()

    streamScenario = 'pending'
    submit(mounted.container, 'edit 1')
    await vi.advanceTimersByTimeAsync(0)
    await nextTick()
    // Auto-check banner is active and auto-commit cancel button is hidden.
    expect(mounted.container.querySelector(BANNER)).not.toBeNull()
    expect(mounted.container.querySelector(BTN_AUTOCOMMIT_CANCEL)).toBeNull()

    // Cancel auto-check: auto-commit stays cancelled even after waiting past cadence.
    await click(mounted.container, BTN_CANCEL)
    await vi.advanceTimersByTimeAsync(5000)
    await nextTick()
    expect(commitCalls).toBe(0)
    expect(mounted.container.querySelector(BTN_AUTOCOMMIT_CANCEL)).toBeNull()

    // 2. Verify returning 'error' cancels auto-commit.
    verifyMode = 'error'
    submit(mounted.container, 'edit 2')
    await vi.advanceTimersByTimeAsync(0)
    await nextTick()
    await click(mounted.container, BTN_NOW)
    await vi.advanceTimersByTimeAsync(0)
    await nextTick()
    // Dismiss auto-fix countdown so autoCommitHeld clears, confirming auto-commit itself was cancelled.
    const autoFixCancel = mounted.container.querySelector<HTMLElement>(
      '[data-mol-id="chat-autofix-cancel"]',
    )
    autoFixCancel?.click()
    await nextTick()
    await vi.advanceTimersByTimeAsync(5000)
    await nextTick()
    expect(commitCalls).toBe(0)

    // 3. Verify throwing an error cancels auto-commit.
    verifyMode = 'throw'
    submit(mounted.container, 'edit 3')
    await vi.advanceTimersByTimeAsync(0)
    await nextTick()
    await click(mounted.container, BTN_NOW)
    await vi.advanceTimersByTimeAsync(0)
    await nextTick()
    await vi.advanceTimersByTimeAsync(5000)
    await nextTick()
    expect(commitCalls).toBe(0)

    // 4. Verify returning 'skipped' arms auto-commit, showing the cancel button, and clicking cancel aborts the commit.
    verifyMode = 'skipped'
    submit(mounted.container, 'edit 4')
    await vi.advanceTimersByTimeAsync(0)
    await nextTick()
    await click(mounted.container, BTN_NOW)
    await vi.advanceTimersByTimeAsync(0)
    await nextTick()

    const cancelAutoCommitBtn =
      mounted.container.querySelector<HTMLButtonElement>(BTN_AUTOCOMMIT_CANCEL)
    expect(cancelAutoCommitBtn, 'cancel auto-commit button must render when armed').not.toBeNull()
    expect(cancelAutoCommitBtn?.getAttribute('aria-label')).toBe('Cancel auto-commit')
    expect(cancelAutoCommitBtn?.textContent).toBe('Cancel')

    cancelAutoCommitBtn?.click()
    await nextTick()
    expect(mounted.container.querySelector(BTN_AUTOCOMMIT_CANCEL)).toBeNull()
    await vi.advanceTimersByTimeAsync(5000)
    await nextTick()
    expect(commitCalls).toBe(0)

    // 5. verification_result error cancels auto-commit, while verification_result ok arms and commits.
    mounted.props.gitStatusTick = 2
    await nextTick()
    expect(mounted.container.querySelector(BTN_AUTOCOMMIT_CANCEL)).not.toBeNull()

    streamScenario = 'vr-error'
    submit(mounted.container, 'edit 5')
    await vi.advanceTimersByTimeAsync(0)
    await nextTick()
    mounted.container.querySelector<HTMLElement>('[data-mol-id="chat-autofix-cancel"]')?.click()
    await nextTick()
    await vi.advanceTimersByTimeAsync(5000)
    await nextTick()
    expect(commitCalls).toBe(0)

    streamScenario = 'vr-ok'
    submit(mounted.container, 'edit 6')
    await vi.advanceTimersByTimeAsync(0)
    await nextTick()
    expect(mounted.container.querySelector(BTN_AUTOCOMMIT_CANCEL)).not.toBeNull()
    await vi.advanceTimersByTimeAsync(3000)
    await nextTick()
    expect(commitCalls).toBe(1)
  })
})
