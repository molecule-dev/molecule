// @vitest-environment jsdom
/**
 * Deferred post-response auto-check countdown parity tests for `ChatPanel`:
 * `deferVerification=1` endpoint wiring, `autoCheckSeconds` hydration,
 * `verification_pending` arming, 1s countdown, pause-on-input, Check now /
 * Pause / Resume / Cancel + AbortController abort, cancellation on new turn
 * (`isLoading`), `autoCommit` hold while active, `POST /projects/:id/verify`
 * hand-off into `autoFix` and pending-files refresh, and banner rendering right
 * above the auto-fix banner without em-dashes.
 *
 * @module
 */

import '@molecule/app-framework-conformance/ui/setup'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ChatConfig, ChatMessage, ChatProvider, ChatStreamEvent } from '@molecule/app-ai-chat'
import { resetChatStoresForTests } from '@molecule/app-angular/chat'
import type { HttpClient, HttpResponse, RequestConfig } from '@molecule/app-http'
import { createSimpleI18nProvider, setProvider } from '@molecule/app-i18n'
import { setIconSet } from '@molecule/app-icons'
import { setClassMap } from '@molecule/app-ui'
import { classMap } from '@molecule/app-ui-tailwind'

import {
  buildRejectingHttpClient,
  makeStorage,
  mountPanel,
  PANEL_TEST_TIMEOUT_MS,
  type PanelMount,
  responseOf,
  settle,
  submit,
} from './chat-panel-harness.js'

const PROJECT_ID = 'proj-autocheck'

const BANNER = '[data-mol-id="chat-autocheck-banner"]'
const BTN_NOW = '[data-mol-id="chat-autocheck-now"]'
const BTN_PAUSE = '[data-mol-id="chat-autocheck-pause"]'
const BTN_RESUME = '[data-mol-id="chat-autocheck-resume"]'
const BTN_CANCEL = '[data-mol-id="chat-autocheck-cancel"]'
const AUTOCOMMIT_BADGE = '[data-mol-id="chat-autocommit-badge"]'
const AUTOCOMMIT_CANCEL = '[data-mol-id="chat-autocommit-cancel"]'
const AUTOFIX_PAUSE = '[data-mol-id="chat-autofix-pause"]'

/** The mount alive right now, if any. */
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
  vi.restoreAllMocks()
})

/**
 * Clicks an element in the document and lets Angular settle.
 *
 * @param selector - CSS selector of the button to click.
 */
async function click(selector: string): Promise<void> {
  const el = document.querySelector<HTMLElement>(selector)
  expect(el, `${selector} should render`).not.toBeNull()
  el?.click()
  await settle(mounted)
}

describe('ChatPanel deferred auto-check countdown', () => {
  it(
    'appends deferVerification=1 to the chat endpoint with and without a conversationId',
    { timeout: PANEL_TEST_TIMEOUT_MS },
    async () => {
      const endpoints: string[] = []
      const chat: ChatProvider = {
        name: 'stub',
        sendMessage: async (): Promise<void> => {},
        abort: (): void => {},
        clearHistory: async (): Promise<void> => {},
        loadHistory: async (config: ChatConfig): Promise<ChatMessage[]> => {
          endpoints.push(config.endpoint)
          return []
        },
      }
      const http: HttpClient = {
        ...buildRejectingHttpClient(),
        get: async (url: string): Promise<HttpResponse<never>> => {
          if (url === `/projects/${PROJECT_ID}`) return responseOf({ settings: {} })
          if (url.endsWith('/conversations')) return responseOf({ conversations: [] })
          if (url.endsWith('/git-status')) return responseOf({ files: [] })
          if (url.endsWith('/files-list')) return responseOf({ files: [] })
          return responseOf({})
        },
      }

      mounted = await mountPanel({
        http,
        chat,
        projectId: PROJECT_ID,
        props: { deferVerification: true },
      })
      await vi.waitFor(() => {
        expect(endpoints).toContain(`/projects/${PROJECT_ID}/chat?deferVerification=1`)
      })

      mounted.unmount()
      mounted = null
      endpoints.length = 0
      resetChatStoresForTests()

      mounted = await mountPanel({
        http,
        chat,
        projectId: PROJECT_ID,
        props: { deferVerification: true, conversationId: 'conv-42' },
      })
      await vi.waitFor(() => {
        expect(endpoints).toContain(
          `/projects/${PROJECT_ID}/chat?conversationId=conv-42&deferVerification=1`,
        )
      })
    },
  )

  it(
    'hydrates autoCheckSeconds, counts down on verification_pending, posts /verify, feeds errors into autoFix, and holds autoCommit',
    { timeout: PANEL_TEST_TIMEOUT_MS },
    async () => {
      const verifyCalls: { url: string; body: unknown; signal?: AbortSignal }[] = []
      const commitSpy = vi.fn<
        (url: string, data?: unknown, config?: RequestConfig) => Promise<HttpResponse<never>>
      >(async () => responseOf({ ok: true, committed: true, message: 'auto', files: ['src/a.ts'] }))

      let resolveVerify: ((res: HttpResponse<never>) => void) | null = null
      const http: HttpClient = {
        ...buildRejectingHttpClient(),
        get: async (url: string): Promise<HttpResponse<never>> => {
          if (url === `/projects/${PROJECT_ID}`) {
            return responseOf({ settings: { autoCheckSeconds: 2, autoCommitSeconds: 1 } })
          }
          if (url === `/projects/${PROJECT_ID}/git-status`) {
            return responseOf({ files: [{ path: 'src/a.ts', status: 'M' }] })
          }
          if (url.endsWith('/conversations')) return responseOf({ conversations: [] })
          if (url.endsWith('/files-list')) return responseOf({ files: [] })
          return responseOf({})
        },
        post: async (
          url: string,
          data?: unknown,
          config?: RequestConfig,
        ): Promise<HttpResponse<never>> => {
          if (url === `/projects/${PROJECT_ID}/verify`) {
            verifyCalls.push({ url, body: data, signal: config?.signal })
            return new Promise<HttpResponse<never>>((resolve) => {
              resolveVerify = resolve
            })
          }
          if (url === `/projects/${PROJECT_ID}/commit`) {
            return commitSpy(url, data, config)
          }
          return responseOf({})
        },
        patch: async () => responseOf({}),
      }

      const chat: ChatProvider = {
        name: 'stub',
        sendMessage: async (
          _message: string,
          _config: ChatConfig,
          onEvent: (event: ChatStreamEvent) => void,
        ): Promise<void> => {
          onEvent({
            type: 'verification_pending',
            changedPaths: ['src/a.ts'],
            integrationMode: true,
            conversationId: 'conv-1',
          } as unknown as ChatStreamEvent)
          onEvent({ type: 'done' })
        },
        abort: (): void => {},
        clearHistory: async (): Promise<void> => {},
        loadHistory: async (): Promise<ChatMessage[]> => [],
      }

      mounted = await mountPanel({
        http,
        chat,
        projectId: PROJECT_ID,
        props: { deferVerification: true, gitStatusTick: 0 },
      })
      await vi.waitFor(() => {
        expect(document.querySelector('[data-mol-chat-input]')).not.toBeNull()
      })
      // Let settings hydrate before sending.
      await settle(mounted)

      submit(mounted.container, 'edit src/a.ts')

      // Countdown banner renders with 2s (hydrated from autoCheckSeconds: 2).
      await vi.waitFor(() => {
        const banner = document.querySelector(BANNER)
        expect(banner).not.toBeNull()
        expect(banner?.textContent).toContain('Checking code in 2s...')
        expect(banner?.textContent).not.toContain('\u2014')
      })

      // Signal a file mutation so auto-commit arms at 1s; it must stay held while auto-check is active.
      mounted.props['gitStatusTick'] = 1
      mounted.tick()
      expect(document.querySelector(AUTOCOMMIT_CANCEL)).toBeNull()

      // Pause / Resume / Pause on input.
      await click(BTN_PAUSE)
      expect(document.querySelector(BANNER)?.textContent).toContain('Auto-check paused')
      expect(document.querySelector(BTN_RESUME)).not.toBeNull()

      await click(BTN_RESUME)
      expect(document.querySelector(BANNER)?.textContent).toContain('Checking code in')

      // Typing into the composer pauses auto-check alongside auto-fix.
      const textarea = document.querySelector<HTMLTextAreaElement>('[data-mol-chat-input]')
      expect(textarea).not.toBeNull()
      if (textarea) {
        textarea.value = 'typing'
        textarea.dispatchEvent(new Event('input', { bubbles: true }))
      }
      await settle(mounted)
      expect(document.querySelector(BANNER)?.textContent).toContain('Auto-check paused')

      // Auto-commit has still not fired while auto-check is active.
      expect(commitSpy).not.toHaveBeenCalled()

      // Resume and let the 1s countdown tick naturally from 2s to 1s and fire /verify automatically.
      await click(BTN_RESUME)
      await vi.waitFor(
        () => {
          expect(document.querySelector(BANNER)?.textContent).toContain('Checking code in 1s...')
        },
        { timeout: 2500 },
      )
      await vi.waitFor(
        () => {
          expect(verifyCalls).toHaveLength(1)
        },
        { timeout: 2500 },
      )
      expect(verifyCalls[0]).toMatchObject({
        url: `/projects/${PROJECT_ID}/verify`,
        body: {
          changedPaths: ['src/a.ts'],
          integrationMode: true,
          conversationId: 'conv-1',
        },
      })
      expect(document.querySelector(BANNER)?.textContent).toContain(
        'Checking code (lint and typecheck)...',
      )
      expect(document.querySelector(BTN_NOW)).toBeNull()
      expect(commitSpy).not.toHaveBeenCalled()

      // Resolve /verify with an error -> feeds into auto-fix countdown banner.
      resolveVerify?.(
        responseOf({
          status: 'error',
          output: 'src/a.ts(1,1): error TS2304: Cannot find name "x"',
          categories: ['type'],
          changedPaths: ['src/a.ts'],
        }),
      )
      await vi.waitFor(() => {
        expect(document.querySelector(BANNER)).toBeNull()
        expect(document.querySelector(AUTOFIX_PAUSE)).not.toBeNull()
      })
    },
  )

  it(
    'refreshes pending files when /verify returns ok and aborts in-flight /verify on Cancel or new turn',
    { timeout: PANEL_TEST_TIMEOUT_MS },
    async () => {
      let gitStatusCount = 0
      let abortSignal: AbortSignal | undefined
      let verifyMode: 'ok' | 'hang' = 'ok'
      let releaseTurn: (() => void) | null = null

      const http: HttpClient = {
        ...buildRejectingHttpClient(),
        get: async (url: string): Promise<HttpResponse<never>> => {
          if (url === `/projects/${PROJECT_ID}`) {
            return responseOf({ settings: { autoCheckSeconds: 5 } })
          }
          if (url === `/projects/${PROJECT_ID}/git-status`) {
            gitStatusCount++
            return responseOf({ files: [] })
          }
          if (url.endsWith('/conversations')) return responseOf({ conversations: [] })
          if (url.endsWith('/files-list')) return responseOf({ files: [] })
          return responseOf({})
        },
        post: async (
          url: string,
          _data?: unknown,
          config?: RequestConfig,
        ): Promise<HttpResponse<never>> => {
          if (url === `/projects/${PROJECT_ID}/verify`) {
            abortSignal = config?.signal
            if (verifyMode === 'ok') {
              return responseOf({ status: 'ok' })
            }
            return new Promise<HttpResponse<never>>((_resolve, reject) => {
              config?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
            })
          }
          return responseOf({})
        },
      }

      let turnNumber = 0
      const chat: ChatProvider = {
        name: 'stub',
        sendMessage: async (
          _message: string,
          _config: ChatConfig,
          onEvent: (event: ChatStreamEvent) => void,
        ): Promise<void> => {
          turnNumber++
          if (turnNumber <= 2) {
            onEvent({
              type: 'verification_pending',
              changedPaths: ['src/b.ts'],
            } as unknown as ChatStreamEvent)
            onEvent({ type: 'done' })
            return
          }
          // Third turn hangs so isLoading stays true and cancels any active auto-check.
          await new Promise<void>((resolve) => {
            releaseTurn = resolve
          })
          onEvent({ type: 'done' })
        },
        abort: (): void => {},
        clearHistory: async (): Promise<void> => {},
        loadHistory: async (): Promise<ChatMessage[]> => [],
      }

      mounted = await mountPanel({
        http,
        chat,
        projectId: PROJECT_ID,
        props: { deferVerification: true },
      })
      await vi.waitFor(() => {
        expect(document.querySelector('[data-mol-chat-input]')).not.toBeNull()
      })
      await settle(mounted)

      // 1) ok response refreshes pending files.
      submit(mounted.container, 'first turn')
      await vi.waitFor(() => {
        expect(document.querySelector(BTN_NOW)).not.toBeNull()
      })
      const beforeOk = gitStatusCount
      await click(BTN_NOW)
      await vi.waitFor(() => {
        expect(document.querySelector(BANNER)).toBeNull()
        expect(gitStatusCount).toBeGreaterThan(beforeOk)
      })

      // 2) hanging /verify is aborted when Cancel is clicked.
      verifyMode = 'hang'
      submit(mounted.container, 'second turn')
      await vi.waitFor(() => {
        expect(document.querySelector(BTN_NOW)).not.toBeNull()
      })
      await click(BTN_NOW)
      await vi.waitFor(() => {
        expect(abortSignal).toBeDefined()
        expect(abortSignal?.aborted).toBe(false)
      })
      await click(BTN_CANCEL)
      expect(abortSignal?.aborted).toBe(true)
      expect(document.querySelector(BANNER)).toBeNull()

      // 3) active countdown is cancelled as soon as a new turn starts (isLoading).
      turnNumber = 1
      submit(mounted.container, 'arm again')
      await vi.waitFor(() => {
        expect(document.querySelector(BANNER)).not.toBeNull()
      })
      submit(mounted.container, 'follow-up while counting')
      await vi.waitFor(() => {
        expect(document.querySelector(BANNER)).toBeNull()
      })
      releaseTurn?.()
    },
  )

  it(
    'ignores verification_pending for read-only viewers and pushed teammate events',
    { timeout: PANEL_TEST_TIMEOUT_MS },
    async () => {
      let pushHandler: ((conversationId: string, event: ChatStreamEvent) => void) | null = null
      const http: HttpClient = {
        ...buildRejectingHttpClient(),
        get: async (url: string): Promise<HttpResponse<never>> => {
          if (url === `/projects/${PROJECT_ID}`) return responseOf({ settings: {} })
          if (url.endsWith('/conversations')) return responseOf({ conversations: [] })
          if (url.endsWith('/git-status')) return responseOf({ files: [] })
          if (url.endsWith('/files-list')) return responseOf({ files: [] })
          return responseOf({})
        },
      }
      const chat: ChatProvider = {
        name: 'stub',
        sendMessage: async (): Promise<void> => {},
        abort: (): void => {},
        clearHistory: async (): Promise<void> => {},
        loadHistory: async (): Promise<ChatMessage[]> => [],
      }

      mounted = await mountPanel({
        http,
        chat,
        projectId: PROJECT_ID,
        props: {
          conversationId: 'c-push',
          onRegisterPushHandler: (
            handler: ((conversationId: string, event: ChatStreamEvent) => void) | null,
          ) => {
            pushHandler = handler
          },
        },
      })
      await vi.waitFor(() => {
        expect(pushHandler).not.toBeNull()
      })
      pushHandler?.('c-push', {
        type: 'verification_pending',
        changedPaths: ['src/teammate.ts'],
      } as unknown as ChatStreamEvent)
      await settle(mounted)
      expect(document.querySelector(BANNER)).toBeNull()

      // Read-only viewer also never arms auto-check on verification_pending.
      mounted.unmount()
      mounted = null
      resetChatStoresForTests()
      let viewerOnEvent: ((event: ChatStreamEvent) => void) | null = null
      mounted = await mountPanel({
        http,
        chat: {
          ...chat,
          sendMessage: async (_m, _c, onEvent) => {
            viewerOnEvent = onEvent
            onEvent({
              type: 'verification_pending',
              changedPaths: ['src/viewer.ts'],
            } as unknown as ChatStreamEvent)
            onEvent({ type: 'done' })
          },
        },
        projectId: PROJECT_ID,
        props: { canEdit: false, canSendTeamMessages: true },
      })
      await settle(mounted)
      expect(viewerOnEvent).toBeNull()
      expect(document.querySelector(BANNER)).toBeNull()
    },
  )

  it(
    'supports /autocheck command, debounced persistence, /settings display + edit prefill, and modelSelectionSignal re-hydration',
    { timeout: PANEL_TEST_TIMEOUT_MS },
    async () => {
      let serverSettings: Record<string, unknown> = { autoCheckSeconds: 15, autoCommitSeconds: 0 }
      const patchSpy = vi.fn<
        (url: string, data?: unknown, config?: RequestConfig) => Promise<HttpResponse<never>>
      >(async () => responseOf({}))

      const http: HttpClient = {
        ...buildRejectingHttpClient(),
        get: async (url: string): Promise<HttpResponse<never>> => {
          if (url === `/projects/${PROJECT_ID}`) return responseOf({ settings: serverSettings })
          if (url.endsWith('/conversations')) return responseOf({ conversations: [] })
          if (url.endsWith('/git-status')) return responseOf({ files: [] })
          if (url.endsWith('/files-list')) return responseOf({ files: [] })
          return responseOf({})
        },
        patch: patchSpy,
      }
      const chat: ChatProvider = {
        name: 'stub',
        sendMessage: async (): Promise<void> => {},
        abort: (): void => {},
        clearHistory: async (): Promise<void> => {},
        loadHistory: async (): Promise<ChatMessage[]> => [],
      }

      mounted = await mountPanel({
        http,
        chat,
        projectId: PROJECT_ID,
        props: { modelSelectionSignal: 0 },
      })
      await vi.waitFor(() => {
        expect(document.querySelector('[data-mol-id="chat-settings-button"]')).not.toBeNull()
      })
      await settle(mounted)
      expect(patchSpy).not.toHaveBeenCalled()

      // /settings displays the hydrated autoCheck delay and its Edit button prefills '/autocheck '.
      await click('[data-mol-id="chat-settings-button"]')
      await vi.waitFor(() => {
        const row = document.querySelector('[data-mol-id="setting-row-autoCheck"]')
        expect(row).not.toBeNull()
        expect(row?.textContent).toContain('After 15s')
      })
      await click('[data-mol-id="setting-edit-autoCheck"]')
      const textarea = document.querySelector<HTMLTextAreaElement>('[data-mol-chat-input]')
      expect(textarea?.value).toBe('/autocheck ')

      // Bare /autocheck (already prefilled as '/autocheck ') shows usage without patching.
      submit(mounted.container, '/autocheck ')
      await vi.waitFor(() => {
        expect(document.body.textContent).toContain('Usage: /autocheck <seconds>')
      })
      expect(patchSpy).not.toHaveBeenCalled()

      // /autocheck 0 sets immediate mode and debounce-PATCHes settings.autoCheckSeconds = 0.
      submit(mounted.container, '/autocheck 0')
      await vi.waitFor(() => {
        expect(document.body.textContent).toContain(
          'Auto-check delay set to 0s: lint and typecheck will run immediately after edits.',
        )
      })
      await vi.waitFor(
        () => {
          expect(patchSpy).toHaveBeenCalledWith(`/projects/${PROJECT_ID}`, {
            settings: { autoCheckSeconds: 0 },
          })
        },
        { timeout: 2000 },
      )
      await click('[data-mol-id="chat-settings-button"]')
      await vi.waitFor(() => {
        expect(
          document.querySelector('[data-mol-id="setting-row-autoCheck"]')?.textContent,
        ).toContain('Immediate')
      })

      // /autocheck 30 sets 30s delay and debounce-PATCHes settings.autoCheckSeconds = 30.
      submit(mounted.container, '/autocheck 30')
      await vi.waitFor(() => {
        expect(document.body.textContent).toContain('Auto-check delay set to 30s after edits.')
      })
      await vi.waitFor(
        () => {
          expect(patchSpy).toHaveBeenCalledWith(`/projects/${PROJECT_ID}`, {
            settings: { autoCheckSeconds: 30 },
          })
        },
        { timeout: 2000 },
      )
      expect(patchSpy).toHaveBeenCalledTimes(2)

      // modelSelectionSignal re-hydrates autoCheckSeconds without echoing a PATCH.
      serverSettings = { autoCheckSeconds: 8, autoCommitSeconds: 0 }
      mounted.props['modelSelectionSignal'] = 1
      mounted.tick()
      await click('[data-mol-id="chat-settings-button"]')
      await vi.waitFor(() => {
        expect(
          document.querySelector('[data-mol-id="setting-row-autoCheck"]')?.textContent,
        ).toContain('After 8s')
      })
      await new Promise((resolve) => setTimeout(resolve, 650))
      expect(patchSpy).toHaveBeenCalledTimes(2)
    },
  )

  it(
    'gates auto-commit on verification outcome and exposes the cancelable auto-commit button',
    { timeout: 20_000 },
    async () => {
      let verifyResult: 'skipped' | 'reject' = 'skipped'
      const commitSpy = vi.fn<
        (url: string, data?: unknown, config?: RequestConfig) => Promise<HttpResponse<never>>
      >(async () => responseOf({ ok: true, committed: true, message: 'auto', files: ['src/a.ts'] }))

      const http: HttpClient = {
        ...buildRejectingHttpClient(),
        get: async (url: string): Promise<HttpResponse<never>> => {
          if (url === `/projects/${PROJECT_ID}`) {
            return responseOf({ settings: { autoCheckSeconds: 5, autoCommitSeconds: 2 } })
          }
          if (url === `/projects/${PROJECT_ID}/git-status`) {
            return responseOf({ files: [{ path: 'src/a.ts', status: 'M' }] })
          }
          if (url.endsWith('/conversations')) return responseOf({ conversations: [] })
          if (url.endsWith('/files-list')) return responseOf({ files: [] })
          return responseOf({})
        },
        post: async (
          url: string,
          data?: unknown,
          config?: RequestConfig,
        ): Promise<HttpResponse<never>> => {
          if (url === `/projects/${PROJECT_ID}/verify`) {
            if (verifyResult === 'reject') throw new Error('verify failed')
            return responseOf({ status: 'skipped' })
          }
          if (url === `/projects/${PROJECT_ID}/commit`) {
            return commitSpy(url, data, config)
          }
          return responseOf({})
        },
        patch: async () => responseOf({}),
      }

      let streamMode: 'pending' | 'verify-error' | 'verify-ok' = 'pending'
      const chat: ChatProvider = {
        name: 'stub',
        sendMessage: async (
          _message: string,
          _config: ChatConfig,
          onEvent: (event: ChatStreamEvent) => void,
        ): Promise<void> => {
          if (streamMode === 'pending') {
            onEvent({
              type: 'verification_pending',
              changedPaths: ['src/a.ts'],
            } as unknown as ChatStreamEvent)
          } else if (streamMode === 'verify-error') {
            onEvent({
              type: 'verification_result',
              status: 'error',
              output: 'lint failed',
              categories: ['lint'],
              changedPaths: ['src/a.ts'],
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

      mounted = await mountPanel({
        http,
        chat,
        projectId: PROJECT_ID,
        props: { deferVerification: true, gitStatusTick: 0 },
      })
      await vi.waitFor(() => {
        expect(document.querySelector(AUTOCOMMIT_BADGE)).not.toBeNull()
      })
      await settle(mounted)

      // 1) Arm auto-commit via gitStatusTick -> cancel button appears beside badge.
      mounted.props['gitStatusTick'] = 1
      mounted.tick()
      const cancelBtn = await vi.waitFor(() => {
        const el = document.querySelector<HTMLButtonElement>(AUTOCOMMIT_CANCEL)
        expect(el).not.toBeNull()
        return el as HTMLButtonElement
      })
      expect(cancelBtn.getAttribute('aria-label')).toBe('Cancel auto-commit')
      expect(cancelBtn.textContent?.trim()).toBe('Cancel')

      // Clicking Cancel stops propagation (commit bar stays collapsed) and disarms auto-commit.
      const toggleBefore = document
        .querySelector('[data-mol-id="chat-commit-toggle"]')
        ?.getAttribute('aria-expanded')
      await click(AUTOCOMMIT_CANCEL)
      expect(document.querySelector(AUTOCOMMIT_CANCEL)).toBeNull()
      expect(
        document.querySelector('[data-mol-id="chat-commit-toggle"]')?.getAttribute('aria-expanded'),
      ).toBe(toggleBefore)

      // 2) verification_pending cancels armed auto-commit; cancelling auto-check keeps it cancelled.
      mounted.props['gitStatusTick'] = 2
      mounted.tick()
      await vi.waitFor(() => {
        expect(document.querySelector(AUTOCOMMIT_CANCEL)).not.toBeNull()
      })
      streamMode = 'pending'
      submit(mounted.container, 'turn 1')
      await vi.waitFor(() => {
        expect(document.querySelector(BANNER)).not.toBeNull()
        expect(document.querySelector(AUTOCOMMIT_CANCEL)).toBeNull()
      })
      await click(BTN_CANCEL)
      expect(document.querySelector(BANNER)).toBeNull()
      expect(document.querySelector(AUTOCOMMIT_CANCEL)).toBeNull()

      // 3) POST /verify rejecting keeps auto-commit cancelled.
      verifyResult = 'reject'
      submit(mounted.container, 'turn 2')
      await vi.waitFor(() => {
        expect(document.querySelector(BTN_NOW)).not.toBeNull()
      })
      await click(BTN_NOW)
      await vi.waitFor(() => {
        expect(document.querySelector(BANNER)).toBeNull()
      })
      expect(document.querySelector(AUTOCOMMIT_CANCEL)).toBeNull()
      expect(commitSpy).not.toHaveBeenCalled()

      // 4) verification_result error cancels auto-commit; verification_result ok re-arms it.
      mounted.props['gitStatusTick'] = 3
      mounted.tick()
      await vi.waitFor(() => {
        expect(document.querySelector(AUTOCOMMIT_CANCEL)).not.toBeNull()
      })
      streamMode = 'verify-error'
      submit(mounted.container, 'turn 3')
      await vi.waitFor(() => {
        expect(document.querySelector(AUTOFIX_PAUSE)).not.toBeNull()
        expect(document.querySelector(AUTOCOMMIT_CANCEL)).toBeNull()
      })
      // Dismiss turn 3's auto-fix countdown so it does not hold auto-commit on turn 4.
      await click('[data-mol-id="chat-autofix-cancel"]')
      streamMode = 'verify-ok'
      submit(mounted.container, 'turn 4')
      await vi.waitFor(() => {
        expect(document.querySelector(AUTOCOMMIT_CANCEL)).not.toBeNull()
      })
      // Cancel so we can test /verify skipped cleanly.
      await click(AUTOCOMMIT_CANCEL)
      expect(document.querySelector(AUTOCOMMIT_CANCEL)).toBeNull()

      // 5) POST /verify returning 'skipped' arms auto-commit and fires /commit.
      verifyResult = 'skipped'
      streamMode = 'pending'
      submit(mounted.container, 'turn 5')
      await vi.waitFor(() => {
        expect(document.querySelector(BTN_NOW)).not.toBeNull()
      })
      await click(BTN_NOW)
      await vi.waitFor(() => {
        expect(document.querySelector(BANNER)).toBeNull()
        expect(document.querySelector(AUTOCOMMIT_CANCEL)).not.toBeNull()
      })
      await vi.waitFor(
        () => {
          expect(commitSpy).toHaveBeenCalledWith(
            `/projects/${PROJECT_ID}/commit`,
            undefined,
            undefined,
          )
        },
        { timeout: 6000 },
      )
    },
  )
})
