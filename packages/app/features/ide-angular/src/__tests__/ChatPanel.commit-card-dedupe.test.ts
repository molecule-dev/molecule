// @vitest-environment jsdom
/**
 * One commit, one card — plus the commit bar's reconcile, no-op and hold rules.
 *
 * Port of `@molecule/app-ide-react/src/__tests__/ChatPanel.commit-card-dedupe.test.tsx`
 * with the same test names and the same assertions: a stale restored count is
 * reconciled when Git has no changes, a busy commit keeps the real count and
 * explains itself (also in German), returning to the workspace refreshes Git,
 * an older status response cannot restore an obsolete count, `/commit` shares
 * the no-op feedback and reconciliation, the live auto-commit countdown rides
 * the counted action, and a commit renders once after a history reload brings
 * in its persisted record.
 *
 * @module
 */

import '@molecule/app-framework-conformance/ui/setup'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ChatConfig, ChatMessage, ChatProvider } from '@molecule/app-ai-chat'
import { resetChatStoresForTests } from '@molecule/app-angular/chat'
import type { HttpClient, HttpResponse, RequestConfig } from '@molecule/app-http'
import { createSimpleI18nProvider, setProvider } from '@molecule/app-i18n'
import { setIconSet } from '@molecule/app-icons'
import { de, en } from '@molecule/app-locales-ide'
import { setClassMap } from '@molecule/app-ui'
import { classMap } from '@molecule/app-ui-tailwind'

import {
  mountPanel,
  PANEL_TEST_TIMEOUT_MS,
  type PanelMount,
  responseOf,
  settle,
} from './chat-panel-harness.js'

const SUBJECT = 'feat: add login page'
const FULL_MESSAGE = `${SUBJECT}\n\nCo-authored-by: Synthase <synthase@molecule.dev>`
const HASH = 'abc1234'
const PROJECT_ID = 'proj-commit'

/** Whether the server has persisted the commit record yet. */
let committed = false
let pendingPaths = ['src/Login.tsx']
let autoCommitSeconds = 0
let locale = 'en'
const commitRequest =
  vi.fn<(url: string, data?: unknown, config?: RequestConfig) => Promise<HttpResponse<never>>>()
let delayNextStatus = false
let releaseStatus: (() => void) | undefined
let delayCommit = false
let releaseCommit: (() => void) | undefined
let commitOutcome: 'success' | 'clean' | 'busy' = 'success'
const gitStatusRequest = vi.fn<(url: string) => void>()

/** A provider whose history gains the persisted commit record once it lands. */
function buildChatProvider(onLoadHistory: () => void): ChatProvider {
  return {
    name: 'stub',
    sendMessage: async (): Promise<void> => {},
    abort: (): void => {},
    clearHistory: async (): Promise<void> => {},
    loadHistory: async (_config: ChatConfig): Promise<ChatMessage[]> => {
      onLoadHistory()
      const intro: ChatMessage = { id: 'u1', role: 'user', content: 'hi', timestamp: 1000 }
      if (!committed) return [intro]
      return [
        intro,
        {
          id: 'commit-record-1',
          role: 'system',
          content: FULL_MESSAGE,
          timestamp: Date.now(),
          commitRecord: { message: FULL_MESSAGE, files: ['src/Login.tsx'], hash: HASH },
        },
      ]
    },
  }
}

/** An HTTP client that serves git-status + commit and rejects everything else. */
function buildHttpClient(): HttpClient {
  const reject = (): Promise<never> => Promise.reject(new Error('http disabled in test'))
  const get = (url: string): Promise<HttpResponse<never>> => {
    if (url.endsWith('/git-status')) {
      gitStatusRequest(url)
      const response = responseOf({
        files: committed ? [] : pendingPaths.map((path) => ({ path, status: 'M' })),
      })
      if (delayNextStatus) {
        delayNextStatus = false
        return new Promise((resolve) => {
          releaseStatus = () => resolve(response)
        })
      }
      return Promise.resolve(response)
    }
    if (url === `/projects/${PROJECT_ID}`)
      return Promise.resolve(responseOf({ settings: { autoCommitSeconds } }))
    return reject()
  }
  commitRequest.mockImplementation(async () => {
    if (delayCommit)
      return new Promise((resolve) => {
        releaseCommit = () =>
          resolve(
            commitOutcome === 'success'
              ? responseOf({
                  ok: true,
                  committed: true,
                  message: FULL_MESSAGE,
                  files: ['src/Login.tsx'],
                  hash: HASH,
                })
              : responseOf({
                  ok: true,
                  committed: false,
                  message:
                    commitOutcome === 'clean' ? 'No changes to commit' : 'A build is in progress',
                }),
          )
      })
    if (commitOutcome !== 'success') {
      if (commitOutcome === 'clean') pendingPaths = []
      return responseOf({
        ok: true,
        committed: false,
        message: commitOutcome === 'clean' ? 'No changes to commit' : 'A build is in progress',
      })
    }
    committed = true
    return responseOf({
      ok: true,
      committed: true,
      message: FULL_MESSAGE,
      files: ['src/Login.tsx'],
      hash: HASH,
    })
  })
  return {
    baseURL: '',
    defaultHeaders: {},
    request: reject,
    get,
    post: commitRequest,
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
}

/** The mount alive right now, if any. */
let mounted: PanelMount | null = null

/**
 * Every rendered commit card showing {@link SUBJECT}.
 *
 * @param container - The mount container.
 * @returns The matching `<code>` elements.
 */
function commitCards(container: HTMLElement): Element[] {
  return Array.from(container.querySelectorAll('code')).filter(
    (element) => element.textContent === SUBJECT,
  )
}

/** Props the panel mounts with. */
interface PanelProps {
  projectId?: string
  onCommit?: () => void
  onLoadHistory?: () => void
  onFileDiff?: (path: string) => void
  canEdit?: boolean
  gitStatusTick?: number
}

/** The last mounted panel's props (the tests mutate them, then tick). */
let current: PanelProps = {}

beforeEach(() => {
  committed = false
  pendingPaths = ['src/Login.tsx']
  autoCommitSeconds = 0
  locale = 'en'
  commitRequest.mockReset()
  gitStatusRequest.mockClear()
  commitOutcome = 'success'
  delayNextStatus = false
  releaseStatus = undefined
  delayCommit = false
  releaseCommit = undefined
  current = {}
  setProvider(createSimpleI18nProvider('en', [{ code: 'en', name: 'English', translations: en }]))
  setClassMap(classMap)
  setIconSet(new Proxy({}, { get: () => ({ paths: [], viewBox: '0 0 16 16' }) }))
  resetChatStoresForTests()
  const emptyStorage = (): Storage => ({
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {},
    clear: () => {},
    key: () => null,
    length: 0,
  })
  Object.defineProperty(globalThis, 'localStorage', {
    value: emptyStorage(),
    configurable: true,
    writable: true,
  })
  Object.defineProperty(globalThis, 'sessionStorage', {
    value: emptyStorage(),
    configurable: true,
    writable: true,
  })
  Element.prototype.scrollIntoView = (): void => {}
})

afterEach(() => {
  mounted?.unmount()
  mounted = null
  document.body.innerHTML = ''
  vi.useRealTimers()
  resetChatStoresForTests()
  setProvider(createSimpleI18nProvider('en', [{ code: 'en', name: 'English', translations: en }]))
})

/**
 * Mounts the real panel over the shared stubs.
 *
 * @param props - Per-test props (project, callbacks, tick).
 * @returns The mount container.
 */
async function panel(props: PanelProps = {}): Promise<HTMLElement> {
  current = props
  const i18n = createSimpleI18nProvider(locale, [
    { code: 'en', name: 'English', translations: en },
    { code: 'de', name: 'Deutsch', translations: de },
  ])
  setProvider(i18n)
  mounted?.unmount()
  mounted = await mountPanel({
    http: buildHttpClient(),
    chat: buildChatProvider(() => current.onLoadHistory?.()),
    i18n,
    props: {
      projectId: current.projectId ?? PROJECT_ID,
      isLight: true,
      canEdit: current.canEdit,
      gitStatusTick: current.gitStatusTick ?? 0,
      onCommit: () => current.onCommit?.(),
      onFileDiff: (path: string) => current.onFileDiff?.(path),
    },
  })
  return mounted.container
}

/**
 * Types a message into the composer and submits it.
 *
 * @param container - The mount container.
 * @param text - The message text.
 */
function submit(container: HTMLElement, text: string): void {
  const input = container.querySelector<HTMLTextAreaElement>('[data-mol-chat-input]')
  if (!input) throw new Error('composer input not found')
  input.value = text
  input.dispatchEvent(new Event('input', { bubbles: true }))
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
}

/**
 * Polls an assertion while letting promises resolve and the panel re-render —
 * `vi.waitFor` with the change-detection tick this port needs after a prop
 * change.
 *
 * @param assertion - The assertion to retry.
 */
async function waitForRender(assertion: () => void): Promise<void> {
  let failure: unknown
  for (let attempt = 0; attempt < 200; attempt++) {
    try {
      assertion()
      return
    } catch (error) {
      failure = error
    }
    mounted?.tick()
    for (let index = 0; index < 4; index++) await Promise.resolve()
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw failure
}

describe('ChatPanel combined commit action', () => {
  it.each([
    [0, ['src/Login.tsx'], 'Commit 1 file'],
    [0, ['src/Login.tsx', 'src/Profile.tsx'], 'Commit 2 files'],
    [30, ['src/Login.tsx'], 'Commit 1 file'],
    [30, ['src/Login.tsx', 'src/Profile.tsx'], 'Commit 2 files'],
  ] as const)(
    'combines count and action with cadence %s and files %s',
    { timeout: PANEL_TEST_TIMEOUT_MS },
    async (cadence, paths, label) => {
      autoCommitSeconds = cadence
      pendingPaths = [...paths]
      const onFileDiff = vi.fn()
      const container = await panel({ onFileDiff })
      const action = await vi.waitFor(() => {
        const button = container.querySelector<HTMLButtonElement>(
          `[data-mol-id="${cadence ? 'chat-autocommit-badge' : 'chat-commit-button'}"]`,
        )
        expect(button?.textContent).toBe(label)
        return button as HTMLButtonElement
      })
      const bar = container.querySelector('[data-mol-id="chat-commit-bar"]')
      expect(bar?.textContent).toBe(label)
      expect(bar?.textContent).not.toContain('uncommitted')
      const disclosure = bar?.querySelector<HTMLElement>('[data-mol-id="chat-commit-toggle"]')
      expect(disclosure?.getAttribute('aria-label')).toBe('Show changed files')
      expect(disclosure?.getAttribute('title')).toBe('Show changed files')
      disclosure?.click()
      await waitForRender(() =>
        expect(
          container.querySelector('[data-mol-id="chat-commit-bar-detail"] button'),
        ).not.toBeNull(),
      )
      container.querySelector<HTMLElement>('[data-mol-id="chat-commit-bar-detail"] button')?.click()
      expect(onFileDiff).toHaveBeenCalledWith(paths[0])
      expect(commitRequest).not.toHaveBeenCalled()
      action.click()
      await vi.waitFor(() => expect(commitRequest).toHaveBeenCalledTimes(1))
      expect(commitRequest).toHaveBeenCalledWith('/projects/proj-commit/commit')
    },
  )

  it(
    'reconciles a stale restored-workspace count when Git has no changes',
    { timeout: PANEL_TEST_TIMEOUT_MS },
    async () => {
      pendingPaths = ['AGENTS.md', 'CLAUDE.md', '.agents/skills/config.md']
      commitOutcome = 'clean'
      const onCommit = vi.fn()
      const container = await panel({ onCommit })
      const action = await vi.waitFor(() => {
        const button = container.querySelector<HTMLButtonElement>(
          '[data-mol-id="chat-commit-button"]',
        )
        expect(button?.textContent).toBe('Commit 3 files')
        return button as HTMLButtonElement
      })
      action.click()
      await vi.waitFor(() => expect(container.textContent).toContain('No changes to commit.'))
      await vi.waitFor(() =>
        expect(container.querySelector('[data-mol-id="chat-commit-bar"]')).toBeNull(),
      )
      expect(gitStatusRequest.mock.calls.length).toBeGreaterThan(1)
      expect(onCommit).toHaveBeenCalledTimes(1)
      expect(committed).toBe(false)
      expect(commitCards(container)).toHaveLength(0)
    },
  )

  it(
    'keeps actual pending files and explains a build-in-progress refusal',
    { timeout: PANEL_TEST_TIMEOUT_MS },
    async () => {
      commitOutcome = 'busy'
      const container = await panel()
      const action = await vi.waitFor(() => {
        const button = container.querySelector<HTMLButtonElement>(
          '[data-mol-id="chat-commit-button"]',
        )
        expect(button?.textContent).toBe('Commit 1 file')
        return button as HTMLButtonElement
      })
      action.click()
      await vi.waitFor(() =>
        expect(container.textContent).toContain(
          'Wait for the build to finish before creating a Git commit.',
        ),
      )
      expect(container.querySelector('[data-mol-id="chat-commit-button"]')?.textContent).toBe(
        'Commit 1 file',
      )
      expect(committed).toBe(false)
      expect(commitCards(container)).toHaveLength(0)
    },
  )

  it(
    'explains a busy commit using the actual German locale',
    { timeout: PANEL_TEST_TIMEOUT_MS },
    async () => {
      locale = 'de'
      commitOutcome = 'busy'
      const container = await panel()
      const action = await vi.waitFor(() => {
        const button = container.querySelector<HTMLButtonElement>(
          '[data-mol-id="chat-commit-button"]',
        )
        expect(button).not.toBeNull()
        return button as HTMLButtonElement
      })
      action.click()
      const explanation = de['ide.chat.commitBuildInProgress']
      expect(explanation).toBeTypeOf('string')
      await vi.waitFor(() => expect(container.textContent).toContain(explanation ?? ''))
      expect(container.textContent).not.toContain('Commit skipped:')
      expect(committed).toBe(false)
    },
  )

  it(
    'refreshes external Git changes when returning to the workspace',
    { timeout: PANEL_TEST_TIMEOUT_MS },
    async () => {
      const container = await panel()
      await vi.waitFor(() =>
        expect(container.querySelector('[data-mol-id="chat-commit-button"]')?.textContent).toBe(
          'Commit 1 file',
        ),
      )
      pendingPaths = []
      window.dispatchEvent(new Event('focus'))
      await vi.waitFor(() =>
        expect(container.querySelector('[data-mol-id="chat-commit-bar"]')).toBeNull(),
      )
    },
  )

  it(
    'settles startup Git changes without another click or file edit',
    { timeout: PANEL_TEST_TIMEOUT_MS },
    async () => {
      vi.useFakeTimers()
      const container = await panel()
      await vi.advanceTimersByTimeAsync(0)
      await Promise.resolve()
      expect(container.querySelector('[data-mol-id="chat-commit-button"]')?.textContent).toBe(
        'Commit 1 file',
      )
      pendingPaths = []
      await vi.advanceTimersByTimeAsync(45_000)
      await vi.advanceTimersByTimeAsync(0)
      mounted?.tick()
      expect(container.querySelector('[data-mol-id="chat-commit-bar"]')).toBeNull()
    },
  )

  it(
    'does not let an older Git response restore an obsolete count',
    { timeout: PANEL_TEST_TIMEOUT_MS },
    async () => {
      const container = await panel()
      await vi.waitFor(() =>
        expect(container.querySelector('[data-mol-id="chat-commit-button"]')?.textContent).toBe(
          'Commit 1 file',
        ),
      )
      delayNextStatus = true
      window.dispatchEvent(new Event('focus'))
      expect(releaseStatus).toBeTypeOf('function')
      pendingPaths = []
      window.dispatchEvent(new Event('focus'))
      await vi.waitFor(() =>
        expect(container.querySelector('[data-mol-id="chat-commit-bar"]')).toBeNull(),
      )
      releaseStatus?.()
      await vi.waitFor(() =>
        expect(container.querySelector('[data-mol-id="chat-commit-bar"]')).toBeNull(),
      )
    },
  )

  it(
    'uses the same no-op feedback and reconciliation for /commit',
    { timeout: PANEL_TEST_TIMEOUT_MS },
    async () => {
      commitOutcome = 'clean'
      const container = await panel()
      await vi.waitFor(() =>
        expect(container.querySelector('[data-mol-id="chat-commit-button"]')?.textContent).toBe(
          'Commit 1 file',
        ),
      )
      submit(container, '/commit')
      await vi.waitFor(() => expect(container.textContent).toContain('No changes to commit.'))
      await vi.waitFor(() =>
        expect(container.querySelector('[data-mol-id="chat-commit-bar"]')).toBeNull(),
      )
      expect(commitRequest).toHaveBeenCalledTimes(1)
    },
  )

  it.each(['success', 'clean'] as const)(
    'ignores a late %s commit response after switching projects',
    { timeout: PANEL_TEST_TIMEOUT_MS },
    async (outcome) => {
      delayCommit = true
      commitOutcome = outcome
      const onCommit = vi.fn()
      const container = await panel({ onCommit })
      const action = await vi.waitFor(() => {
        const button = container.querySelector<HTMLButtonElement>(
          '[data-mol-id="chat-commit-button"]',
        )
        expect(button?.textContent).toBe('Commit 1 file')
        return button as HTMLButtonElement
      })
      action.click()
      expect(releaseCommit).toBeTypeOf('function')
      pendingPaths = ['other/one.ts', 'other/two.ts']
      if (mounted) mounted.props['projectId'] = 'project-b'
      mounted?.tick()
      await waitForRender(() =>
        expect(container.querySelector('[data-mol-id="chat-commit-button"]')?.textContent).toBe(
          'Commit 2 files',
        ),
      )
      expect(container.textContent).not.toContain('Committing')
      const statusReads = gitStatusRequest.mock.calls.length
      releaseCommit?.()
      await settle(mounted)
      await settle(mounted)
      expect(container.querySelector('[data-mol-id="chat-commit-button"]')?.textContent).toBe(
        'Commit 2 files',
      )
      expect(gitStatusRequest).toHaveBeenCalledTimes(statusReads)
      expect(onCommit).not.toHaveBeenCalled()
      expect(container.textContent).not.toContain('No changes to commit.')
      expect(commitCards(container)).toHaveLength(0)
    },
  )

  it.each(['clean', 'viewer'] as const)(
    'hides the combined action for a %s tree or role',
    { timeout: PANEL_TEST_TIMEOUT_MS },
    async (state) => {
      if (state === 'clean') pendingPaths = []
      const container = await panel({ canEdit: state !== 'viewer' })
      await vi.waitFor(() => expect(container.textContent).toContain('hi'))
      expect(container.querySelector('[data-mol-id="chat-commit-bar"]')).toBeNull()
    },
  )

  it(
    'puts the live auto-commit countdown in the counted action',
    { timeout: PANEL_TEST_TIMEOUT_MS },
    async () => {
      autoCommitSeconds = 3
      pendingPaths = ['src/Login.tsx', 'src/Profile.tsx']
      const container = await panel({ gitStatusTick: 0 })
      await vi.waitFor(() => {
        expect(container.querySelector('[data-mol-id="chat-autocommit-badge"]')?.textContent).toBe(
          'Commit 2 files',
        )
      })
      if (mounted) mounted.props['gitStatusTick'] = 1
      mounted?.tick()
      await vi.waitFor(() => {
        const badge = container.querySelector('[data-mol-id="chat-autocommit-badge"]')
        expect(badge?.textContent).toMatch(/^Commit 2 files in [123]s$/)
        expect(container.querySelector('[data-mol-id="chat-autocommit-cancel"]')).not.toBeNull()
      })
      container.querySelector<HTMLElement>('[data-mol-id="chat-autocommit-badge"]')?.click()
      await vi.waitFor(() => expect(commitRequest).toHaveBeenCalledTimes(1))
    },
  )

  it(
    'cancels an armed auto-commit countdown when Cancel is clicked without firing a commit',
    { timeout: PANEL_TEST_TIMEOUT_MS },
    async () => {
      autoCommitSeconds = 2
      pendingPaths = ['src/Login.tsx']
      const container = await panel({ gitStatusTick: 0 })
      await vi.waitFor(() => {
        expect(container.querySelector('[data-mol-id="chat-autocommit-badge"]')?.textContent).toBe(
          'Commit 1 file',
        )
      })
      if (mounted) mounted.props['gitStatusTick'] = 1
      mounted?.tick()
      await vi.waitFor(() => {
        expect(container.querySelector('[data-mol-id="chat-autocommit-cancel"]')).not.toBeNull()
      })
      container.querySelector<HTMLElement>('[data-mol-id="chat-autocommit-cancel"]')?.click()
      mounted?.tick()
      await vi.waitFor(() => {
        expect(container.querySelector('[data-mol-id="chat-autocommit-cancel"]')).toBeNull()
      })
      await new Promise((resolve) => setTimeout(resolve, 2300))
      expect(commitRequest).not.toHaveBeenCalled()
    },
  )

  it(
    'never fires a second commit or drops "No changes to commit." when a post-commit gitStatusTick arrives on a clean tree',
    { timeout: PANEL_TEST_TIMEOUT_MS },
    async () => {
      autoCommitSeconds = 1
      pendingPaths = ['package.json', 'package-lock.json']
      const container = await panel({ gitStatusTick: 0 })
      await vi.waitFor(() => {
        expect(container.querySelector('[data-mol-id="chat-autocommit-badge"]')?.textContent).toBe(
          'Commit 2 files',
        )
      })

      // User clicks Commit -> server commits and tree becomes clean.
      pendingPaths = []
      container.querySelector<HTMLElement>('[data-mol-id="chat-autocommit-badge"]')?.click()
      await vi.waitFor(() => expect(commitRequest).toHaveBeenCalledTimes(1))
      await vi.waitFor(() => expect(commitCards(container)).toHaveLength(1))

      // A trailing gitStatusTick (e.g. collaboration git broadcast) arrives after the commit.
      commitOutcome = 'clean'
      if (mounted) mounted.props['gitStatusTick'] = 1
      mounted?.tick()
      await new Promise((resolve) => setTimeout(resolve, 1400))
      mounted?.tick()

      // Auto-commit must NOT fire a redundant /commit or emit a noisy "No changes to commit." card.
      expect(commitRequest).toHaveBeenCalledTimes(1)
      expect(container.textContent).not.toContain('No changes to commit.')
    },
  )

  it.each([
    [0, 'chat-commit-button', 'primary'],
    [30, 'chat-autocommit-badge', 'success'],
  ] as const)(
    'keeps the commit split button inline in the unified work tray, places the arrow inside it, and sizes label text consistently (cadence=%s)',
    { timeout: PANEL_TEST_TIMEOUT_MS },
    async (cadence, actionMolId, color) => {
      autoCommitSeconds = cadence
      pendingPaths = ['src/Login.tsx', 'src/Profile.tsx']
      const container = await panel()
      const action = await vi.waitFor(() => {
        const button = container.querySelector<HTMLButtonElement>(`[data-mol-id="${actionMolId}"]`)
        expect(button?.textContent).toBe('Commit 2 files')
        return button!
      })
      const bar = container.querySelector<HTMLElement>('[data-mol-id="chat-commit-bar"]')!
      const toggle = bar.querySelector<HTMLButtonElement>('[data-mol-id="chat-commit-toggle"]')!

      expect(bar.style.marginLeft).toBe('')
      expect(bar.style.gap).toBe('')
      expect(Array.from(bar.children)).toEqual([action, toggle])

      const labelSpan = action.querySelector('span')
      expect(labelSpan).not.toBeNull()
      expect(labelSpan!.classList.contains(classMap.textSize('sm'))).toBe(true)

      const expectedTokens = classMap
        .button({ variant: 'solid', color, size: 'xs' })
        .split(/\s+/)
        .filter(Boolean)
      for (const token of expectedTokens) {
        expect(action.classList.contains(token)).toBe(true)
        expect(toggle.classList.contains(token)).toBe(true)
      }
      expect(action.style.borderTopRightRadius).toBe('0px')
      expect(action.style.borderBottomRightRadius).toBe('0px')
      expect(action.style.borderRightWidth).toBe('0px')
      expect(toggle.tagName).toBe('BUTTON')
      expect(toggle.style.borderTopLeftRadius).toBe('0px')
      expect(toggle.style.borderBottomLeftRadius).toBe('0px')
      expect(toggle.getAttribute('aria-expanded')).toBe('false')

      toggle.click()
      mounted?.tick()
      await vi.waitFor(() => expect(toggle.getAttribute('aria-expanded')).toBe('true'))
      expect(toggle.querySelector('svg')?.style.transform).toBe('rotate(180deg)')
      expect(container.querySelector('[data-mol-id="chat-commit-bar-detail"]')).not.toBeNull()
      expect(commitRequest).not.toHaveBeenCalled()

      toggle.click()
      mounted?.tick()
      await vi.waitFor(() => expect(toggle.getAttribute('aria-expanded')).toBe('false'))
      expect(container.querySelector('[data-mol-id="chat-commit-bar-detail"]')).toBeNull()
    },
  )
})

describe('ChatPanel commit-card dedupe', () => {
  it(
    'renders a commit once after a history reload brings in its persisted record',
    { timeout: PANEL_TEST_TIMEOUT_MS },
    async () => {
      current = { onLoadHistory: vi.fn() }
      const i18n = createSimpleI18nProvider('en', [
        { code: 'en', name: 'English', translations: en },
      ])
      setProvider(i18n)
      mounted = await mountPanel({
        http: buildHttpClient(),
        chat: buildChatProvider(() => current.onLoadHistory?.()),
        i18n,
        props: { projectId: PROJECT_ID, agentName: 'Synthase', gitStatusTick: 0 },
      })
      const container = mounted.container
      await vi.waitFor(() => expect(container.textContent).toContain('hi'))

      const input = container.querySelector<HTMLTextAreaElement>('[data-mol-chat-input]')
      expect(input).not.toBeNull()
      input!.value = '/commit'
      input!.dispatchEvent(new Event('input', { bubbles: true }))
      input!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))

      // The local card from the commit response.
      await vi.waitFor(() => expect(commitCards(container)).toHaveLength(1))

      // The network comes back → the chat reconciles against the server transcript, which
      // now carries the persisted record for the same commit.
      const loadsBefore = (current.onLoadHistory as ReturnType<typeof vi.fn>).mock.calls.length
      window.dispatchEvent(new Event('online'))
      await vi.waitFor(() =>
        expect(
          (current.onLoadHistory as ReturnType<typeof vi.fn>).mock.calls.length,
        ).toBeGreaterThan(loadsBefore),
      )
      await vi.waitFor(() => expect(container.textContent).not.toContain('Committing'))

      // This is the bug: the local card and the persisted record both rendered.
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(commitCards(container)).toHaveLength(1)
    },
  )
})
