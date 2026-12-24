// @vitest-environment jsdom

/**
 * One commit, one card.
 *
 * The commit endpoint both RETURNS the commit (the panel adds a local card from the
 * response) and PERSISTS it as a `commitRecord` message on the conversation. Any history
 * reload that happens afterwards — a tab refocus, the network coming back, an
 * end-of-turn reconcile — pulls that record into the transcript, and the panel used to
 * render it next to the still-present local card: the same commit twice, until a page
 * refresh dropped the local state.
 *
 * A real jsdom render of {@link ChatPanel} running `/commit` and then a real reconcile.
 *
 * @module
 */

import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import type { ReactElement, ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ChatConfig, ChatMessage, ChatProvider } from '@molecule/app-ai-chat'
import type { HttpClient, HttpResponse } from '@molecule/app-http'
import { createSimpleI18nProvider, setProvider as setI18nProvider } from '@molecule/app-i18n'
import { setIconSet } from '@molecule/app-icons'
import { de, en } from '@molecule/app-locales-ide'
import { HttpProvider, I18nProvider, ThemeProvider } from '@molecule/app-react'
import {
  ChatProvider as ChatContextProvider,
  resetChatStoresForTests,
} from '@molecule/app-react/chat'
import { lightTheme, type ThemeProvider as ThemeProviderType } from '@molecule/app-theme'
import { setClassMap } from '@molecule/app-ui'
import { classMap } from '@molecule/app-ui-tailwind'

import { ChatPanel } from '../components/ChatPanel.js'

const SUBJECT = 'feat: add login page'
const FULL_MESSAGE = `${SUBJECT}\n\nCo-authored-by: Synthase <synthase@molecule.dev>`
const HASH = 'abc1234'

/** Whether the server has persisted the commit record yet. */
let committed = false
let pendingPaths = ['src/Login.tsx']
let autoCommitSeconds = 0
let locale = 'en'
const commitRequest = vi.fn()
let delayCommit = false
let releaseCommit: (() => void) | undefined
let delayNextStatus = false
let releaseStatus: (() => void) | undefined
let commitOutcome: 'success' | 'clean' | 'busy' = 'success'
const gitStatusRequest = vi.fn()

/** A provider whose history gains the persisted commit record once the commit lands. */
function buildChatProvider(loadHistory: () => void): ChatProvider {
  return {
    name: 'stub',
    sendMessage: async (): Promise<void> => {},
    abort: (): void => {},
    clearHistory: async (): Promise<void> => {},
    loadHistory: async (_config: ChatConfig): Promise<ChatMessage[]> => {
      loadHistory()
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
      // The payload stands in for the server's reply; the client contract is
      // caller-generic, which no concrete payload can prove, so the stub types
      // it never and the interface widens it to the caller's T.
      const response: HttpResponse<never> = {
        data: {
          files: committed ? [] : pendingPaths.map((path) => ({ path, status: 'M' })),
        } as never,
        status: 200,
        statusText: 'OK',
        headers: {},
        config: { method: 'GET', url },
      }
      if (delayNextStatus) {
        delayNextStatus = false
        return new Promise((resolve) => {
          releaseStatus = () => resolve(response)
        })
      }
      return Promise.resolve(response)
    }
    if (url === '/projects/proj-commit')
      return Promise.resolve({
        data: { settings: { autoCommitSeconds } } as never,
        status: 200,
        statusText: 'OK',
        headers: {},
        config: { method: 'GET', url },
      })
    return reject()
  }
  // The stub payloads stand in for the server's replies; the client contract is
  // caller-generic, which no concrete payload can prove, so the stubs type them
  // never and the interface widens each to the caller's T.
  const post = (url: string): Promise<HttpResponse<never>> => {
    if (!url.endsWith('/commit')) return reject()
    commitRequest(url)
    if (delayCommit)
      return new Promise((resolve) => {
        releaseCommit = () =>
          resolve({
            data: {
              ok: true,
              committed: commitOutcome === 'success',
              message: commitOutcome === 'success' ? FULL_MESSAGE : 'No changes to commit',
              files: ['src/Login.tsx'],
              hash: HASH,
            } as never,
            status: 200,
            statusText: 'OK',
            headers: {},
            config: { method: 'POST', url },
          })
      })
    if (commitOutcome !== 'success') {
      if (commitOutcome === 'clean') pendingPaths = []
      return Promise.resolve({
        data: {
          ok: true,
          committed: false,
          message: commitOutcome === 'clean' ? 'No changes to commit' : 'A build is in progress',
        } as never,
        status: 200,
        statusText: 'OK',
        headers: {},
        config: { method: 'POST', url },
      })
    }
    committed = true
    return Promise.resolve({
      data: {
        ok: true,
        committed: true,
        message: FULL_MESSAGE,
        files: ['src/Login.tsx'],
        hash: HASH,
      } as never,
      status: 200,
      statusText: 'OK',
      headers: {},
      config: { method: 'POST', url },
    })
  }
  return {
    baseURL: '',
    defaultHeaders: {},
    request: reject,
    get,
    post,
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
}

/** A working in-memory Storage (Node's experimental web-storage shadows jsdom's). */
function makeStorage(): Storage {
  const store = new Map<string, string>()
  return {
    get length(): number {
      return store.size
    },
    clear: () => store.clear(),
    getItem: (k: string) => (store.has(k) ? (store.get(k) as string) : null),
    key: (i: number) => Array.from(store.keys())[i] ?? null,
    removeItem: (k: string) => void store.delete(k),
    setItem: (k: string, v: string) => void store.set(k, String(v)),
  }
}

function buildThemeProvider(): ThemeProviderType {
  return {
    getTheme: () => lightTheme,
    getThemes: () => [lightTheme],
    setTheme: () => {},
    toggleMode: () => {},
    subscribe: () => () => {},
  }
}

/** Every rendered commit card showing {@link SUBJECT}. */
function commitCards(container: HTMLElement): Element[] {
  return Array.from(container.querySelectorAll('code')).filter((el) => el.textContent === SUBJECT)
}

beforeEach(() => {
  setI18nProvider(
    createSimpleI18nProvider('en', [{ code: 'en', name: 'English', translations: en }]),
  )
  committed = false
  pendingPaths = ['src/Login.tsx']
  autoCommitSeconds = 0
  locale = 'en'
  commitRequest.mockClear()
  gitStatusRequest.mockClear()
  commitOutcome = 'success'
  delayNextStatus = false
  delayCommit = false
  releaseCommit = undefined
  releaseStatus = undefined
  setClassMap(classMap)
  setIconSet(new Proxy({}, { get: () => ({ paths: [], viewBox: '0 0 16 16' }) }))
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
  cleanup()
  setI18nProvider(
    createSimpleI18nProvider('en', [{ code: 'en', name: 'English', translations: en }]),
  )
  vi.useRealTimers()
  document.body.innerHTML = ''
})

/** The real panel, including its portalled work tray and existing commit handler. */
function panel(
  props: Partial<Parameters<typeof ChatPanel>[0]> = {},
  httpClient: HttpClient = buildHttpClient(),
): ReactElement {
  // Both catalogs ride along so plural keys resolve their `key_one`/`key_other`
  // forms in whichever locale is active — production always has the locale bond
  // loaded, and the assertions assert that real (catalog) English, not the
  // interpolated inline default.
  const i18n = createSimpleI18nProvider(locale, [
    { code: 'en', name: 'English', translations: en },
    { code: 'de', name: 'Deutsch', translations: de },
  ])
  setI18nProvider(i18n)
  return (
    <I18nProvider provider={i18n}>
      <ThemeProvider provider={buildThemeProvider()}>
        <HttpProvider client={httpClient}>
          <ChatContextProvider provider={buildChatProvider(() => {})}>
            <ChatPanel projectId="proj-commit" {...props} />
          </ChatContextProvider>
        </HttpProvider>
      </ThemeProvider>
    </I18nProvider>
  )
}

describe('ChatPanel combined commit action', () => {
  it.each([
    [0, ['src/Login.tsx'], 'Commit 1 file'],
    [0, ['src/Login.tsx', 'src/Profile.tsx'], 'Commit 2 files'],
    [30, ['src/Login.tsx'], 'Commit 1 file'],
    [30, ['src/Login.tsx', 'src/Profile.tsx'], 'Commit 2 files'],
  ] as const)(
    'combines count and action with cadence %s and files %s',
    async (cadence, paths, label) => {
      autoCommitSeconds = cadence
      pendingPaths = [...paths]
      const onFileDiff = vi.fn()
      const { container } = render(panel({ onFileDiff }))
      const action = await waitFor(() => {
        const button = container.querySelector<HTMLButtonElement>(
          `[data-mol-id="${cadence ? 'chat-autocommit-badge' : 'chat-commit-button'}"]`,
        )
        expect(button?.textContent).toBe(label)
        return button!
      })
      const bar = container.querySelector('[data-mol-id="chat-commit-bar"]')!
      expect(bar.textContent).toBe(label)
      expect(bar.textContent).not.toContain('uncommitted')
      const disclosure = bar.querySelector('[data-mol-id="chat-commit-toggle"]')!
      expect(disclosure.getAttribute('aria-label')).toBe('Show changed files')
      expect(disclosure.getAttribute('title')).toBe('Show changed files')
      fireEvent.click(disclosure)
      fireEvent.click(container.querySelector('[data-mol-id="chat-commit-bar-detail"] button')!)
      expect(onFileDiff).toHaveBeenCalledWith(paths[0])
      expect(commitRequest).not.toHaveBeenCalled()
      fireEvent.click(action)
      await waitFor(() => expect(commitRequest).toHaveBeenCalledTimes(1))
      expect(commitRequest).toHaveBeenCalledWith('/projects/proj-commit/commit')
    },
  )

  it('reconciles a stale restored-workspace count when Git has no changes', async () => {
    pendingPaths = ['AGENTS.md', 'CLAUDE.md', '.agents/skills/config.md']
    commitOutcome = 'clean'
    const onCommit = vi.fn()
    const { container } = render(panel({ onCommit }))
    const action = await waitFor(() => {
      const button = container.querySelector<HTMLButtonElement>(
        '[data-mol-id="chat-commit-button"]',
      )
      expect(button?.textContent).toBe('Commit 3 files')
      return button!
    })
    fireEvent.click(action)
    await waitFor(() => expect(container.textContent).toContain('No changes to commit.'))
    await waitFor(() =>
      expect(container.querySelector('[data-mol-id="chat-commit-bar"]')).toBeNull(),
    )
    expect(gitStatusRequest.mock.calls.length).toBeGreaterThan(1)
    expect(onCommit).toHaveBeenCalledTimes(1)
    expect(committed).toBe(false)
    expect(commitCards(container)).toHaveLength(0)
  })

  it('keeps actual pending files and explains a build-in-progress refusal', async () => {
    commitOutcome = 'busy'
    const { container } = render(panel())
    const action = await waitFor(() => {
      const button = container.querySelector<HTMLButtonElement>(
        '[data-mol-id="chat-commit-button"]',
      )
      expect(button?.textContent).toBe('Commit 1 file')
      return button!
    })
    fireEvent.click(action)
    await waitFor(() =>
      expect(container.textContent).toContain(
        'Wait for the build to finish before creating a Git commit.',
      ),
    )
    expect(container.querySelector('[data-mol-id="chat-commit-button"]')?.textContent).toBe(
      'Commit 1 file',
    )
    expect(committed).toBe(false)
    expect(commitCards(container)).toHaveLength(0)
  })

  it('explains a busy commit using the actual German locale', async () => {
    locale = 'de'
    commitOutcome = 'busy'
    const { container } = render(panel())
    const action = await waitFor(() => {
      const button = container.querySelector<HTMLButtonElement>(
        '[data-mol-id="chat-commit-button"]',
      )
      expect(button).not.toBeNull()
      return button!
    })
    fireEvent.click(action)
    const explanation = de['ide.chat.commitBuildInProgress']
    expect(explanation).toBeTypeOf('string')
    await waitFor(() => expect(container.textContent).toContain(explanation!))
    expect(container.textContent).not.toContain('Commit skipped:')
    expect(committed).toBe(false)
  })

  it('refreshes external Git changes when returning to the workspace', async () => {
    const { container } = render(panel())
    await waitFor(() =>
      expect(container.querySelector('[data-mol-id="chat-commit-button"]')?.textContent).toBe(
        'Commit 1 file',
      ),
    )
    pendingPaths = []
    fireEvent.focus(window)
    await waitFor(() =>
      expect(container.querySelector('[data-mol-id="chat-commit-bar"]')).toBeNull(),
    )
  })

  it('settles startup Git changes without another click or file edit', async () => {
    vi.useFakeTimers()
    const { container } = render(panel())
    await act(async () => {})
    expect(container.querySelector('[data-mol-id="chat-commit-button"]')?.textContent).toBe(
      'Commit 1 file',
    )
    pendingPaths = []
    await act(async () => {
      await vi.advanceTimersByTimeAsync(45_000)
    })
    expect(container.querySelector('[data-mol-id="chat-commit-bar"]')).toBeNull()
  })

  it('does not let an older Git response restore an obsolete count', async () => {
    const { container } = render(panel())
    await waitFor(() =>
      expect(container.querySelector('[data-mol-id="chat-commit-button"]')?.textContent).toBe(
        'Commit 1 file',
      ),
    )
    delayNextStatus = true
    fireEvent.focus(window)
    expect(releaseStatus).toBeTypeOf('function')
    pendingPaths = []
    fireEvent.focus(window)
    await waitFor(() =>
      expect(container.querySelector('[data-mol-id="chat-commit-bar"]')).toBeNull(),
    )
    await act(async () => releaseStatus!())
    expect(container.querySelector('[data-mol-id="chat-commit-bar"]')).toBeNull()
  })

  it('uses the same no-op feedback and reconciliation for /commit', async () => {
    commitOutcome = 'clean'
    const { container } = render(panel())
    await waitFor(() =>
      expect(container.querySelector('[data-mol-id="chat-commit-button"]')?.textContent).toBe(
        'Commit 1 file',
      ),
    )
    const input = container.querySelector('[data-mol-chat-input]') as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: '/commit' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(container.textContent).toContain('No changes to commit.'))
    await waitFor(() =>
      expect(container.querySelector('[data-mol-id="chat-commit-bar"]')).toBeNull(),
    )
    expect(commitRequest).toHaveBeenCalledTimes(1)
  })

  it.each(['success', 'clean'] as const)(
    'ignores a late %s commit response after switching projects',
    async (outcome) => {
      delayCommit = true
      commitOutcome = outcome
      const onCommit = vi.fn()
      const view = render(panel({ onCommit }))
      const action = await waitFor(() => {
        const button = view.container.querySelector<HTMLButtonElement>(
          '[data-mol-id="chat-commit-button"]',
        )
        expect(button?.textContent).toBe('Commit 1 file')
        return button!
      })
      fireEvent.click(action)
      expect(releaseCommit).toBeTypeOf('function')
      pendingPaths = ['other/one.ts', 'other/two.ts']
      view.rerender(panel({ projectId: 'project-b', onCommit }))
      await waitFor(() =>
        expect(
          view.container.querySelector('[data-mol-id="chat-commit-button"]')?.textContent,
        ).toBe('Commit 2 files'),
      )
      expect(view.container.textContent).not.toContain('Committing')
      const statusReads = gitStatusRequest.mock.calls.length
      await act(async () => releaseCommit!())
      expect(view.container.querySelector('[data-mol-id="chat-commit-button"]')?.textContent).toBe(
        'Commit 2 files',
      )
      expect(gitStatusRequest).toHaveBeenCalledTimes(statusReads)
      expect(onCommit).not.toHaveBeenCalled()
      expect(view.container.textContent).not.toContain('No changes to commit.')
      expect(commitCards(view.container)).toHaveLength(0)
    },
  )

  it.each(['clean', 'viewer'] as const)(
    'hides the combined action for a %s tree or role',
    async (state) => {
      if (state === 'clean') pendingPaths = []
      const { container } = render(panel({ canEdit: state !== 'viewer' }))
      await waitFor(() => expect(container.textContent).toContain('hi'))
      expect(container.querySelector('[data-mol-id="chat-commit-bar"]')).toBeNull()
    },
  )

  it('puts the live auto-commit countdown in the counted action', async () => {
    autoCommitSeconds = 3
    pendingPaths = ['src/Login.tsx', 'src/Profile.tsx']
    const { container, rerender } = render(panel({ gitStatusTick: 0 }))
    await waitFor(() => {
      expect(container.querySelector('[data-mol-id="chat-autocommit-badge"]')?.textContent).toBe(
        'Commit 2 files',
      )
    })
    rerender(panel({ gitStatusTick: 1 }))
    await waitFor(() => {
      const badge = container.querySelector('[data-mol-id="chat-autocommit-badge"]')!
      expect(badge.textContent).toMatch(/^Commit 2 files in [123]s$/)
      expect(container.querySelector('[data-mol-id="chat-autocommit-cancel"]')).not.toBeNull()
    })
    fireEvent.click(container.querySelector('[data-mol-id="chat-autocommit-badge"]')!)
    await waitFor(() => expect(commitRequest).toHaveBeenCalledTimes(1))
  })

  it('cancels an armed auto-commit countdown when Cancel is clicked without firing a commit', async () => {
    autoCommitSeconds = 2
    pendingPaths = ['src/Login.tsx']
    const http = buildHttpClient()
    const { container, rerender } = render(panel({ gitStatusTick: 0 }, http))
    await waitFor(() => {
      expect(container.querySelector('[data-mol-id="chat-autocommit-badge"]')?.textContent).toBe(
        'Commit 1 file',
      )
    })
    rerender(panel({ gitStatusTick: 1 }, http))
    await waitFor(() => {
      expect(container.querySelector('[data-mol-id="chat-autocommit-cancel"]')).not.toBeNull()
    })
    fireEvent.click(container.querySelector('[data-mol-id="chat-autocommit-cancel"]')!)
    await waitFor(() => {
      expect(container.querySelector('[data-mol-id="chat-autocommit-cancel"]')).toBeNull()
    })
    await new Promise((resolve) => setTimeout(resolve, 2300))
    expect(commitRequest).not.toHaveBeenCalled()
  })

  it('never fires a second commit or drops "No changes to commit." when a post-commit gitStatusTick arrives on a clean tree', async () => {
    autoCommitSeconds = 1
    pendingPaths = ['package.json', 'package-lock.json']
    const { container, rerender } = render(panel({ gitStatusTick: 0 }))
    await waitFor(() => {
      expect(container.querySelector('[data-mol-id="chat-autocommit-badge"]')?.textContent).toBe(
        'Commit 2 files',
      )
    })

    // User clicks Commit -> server commits and tree becomes clean.
    pendingPaths = []
    fireEvent.click(container.querySelector('[data-mol-id="chat-autocommit-badge"]')!)
    await waitFor(() => expect(commitRequest).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(commitCards(container)).toHaveLength(1))

    // A trailing gitStatusTick (e.g. collaboration git broadcast) arrives after the commit.
    commitOutcome = 'clean'
    rerender(panel({ gitStatusTick: 1 }))
    await new Promise((resolve) => setTimeout(resolve, 1400))

    // Auto-commit must NOT fire a redundant /commit or emit a noisy "No changes to commit." card.
    expect(commitRequest).toHaveBeenCalledTimes(1)
    expect(container.textContent).not.toContain('No changes to commit.')
  })

  it.each([
    [0, 'chat-commit-button', 'primary'],
    [30, 'chat-autocommit-badge', 'success'],
  ] as const)(
    'keeps the commit split button inline in the unified work tray, places the arrow inside it, and sizes label text consistently (cadence=%s)',
    async (cadence, actionMolId, color) => {
      autoCommitSeconds = cadence
      pendingPaths = ['src/Login.tsx', 'src/Profile.tsx']
      const { container } = render(panel())
      const action = await waitFor(() => {
        const button = container.querySelector<HTMLButtonElement>(`[data-mol-id="${actionMolId}"]`)
        expect(button?.textContent).toBe('Commit 2 files')
        return button!
      })
      const bar = container.querySelector<HTMLElement>('[data-mol-id="chat-commit-bar"]')!
      const toggle = bar.querySelector<HTMLButtonElement>('[data-mol-id="chat-commit-toggle"]')!

      // Flows inline in the unified left-aligned work bar with zero gap between the two split halves.
      expect(bar.style.marginLeft).toBe('')
      expect(bar.style.gap).toBe('')
      expect(Array.from(bar.children)).toEqual([action, toggle])

      // Text uses the same `cm.textSize('sm')` class as the other buttons in the work bar.
      const labelSpan = action.querySelector('span')
      expect(labelSpan).not.toBeNull()
      expect(labelSpan!.classList.contains(classMap.textSize('sm'))).toBe(true)

      // Both halves wear the same semantic button recipe and square their shared inner seam.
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

      // Expanding the arrow opens the changed-files detail and flips the chevron without committing.
      fireEvent.click(toggle)
      expect(toggle.getAttribute('aria-expanded')).toBe('true')
      expect(toggle.querySelector('svg')?.style.transform).toBe('rotate(180deg)')
      expect(container.querySelector('[data-mol-id="chat-commit-bar-detail"]')).not.toBeNull()
      expect(commitRequest).not.toHaveBeenCalled()

      // Collapsing hides it again.
      fireEvent.click(toggle)
      expect(toggle.getAttribute('aria-expanded')).toBe('false')
      expect(container.querySelector('[data-mol-id="chat-commit-bar-detail"]')).toBeNull()
    },
  )
})

describe('ChatPanel commit-card dedupe', () => {
  it('renders a commit once after a history reload brings in its persisted record', async () => {
    const onLoadHistory = vi.fn()
    const wrap = (children: ReactNode): ReactElement => (
      <I18nProvider
        provider={createSimpleI18nProvider('en', [
          { code: 'en', name: 'English', translations: en },
        ])}
      >
        <ThemeProvider provider={buildThemeProvider()}>
          <HttpProvider client={buildHttpClient()}>
            <ChatContextProvider provider={buildChatProvider(onLoadHistory)}>
              {children}
            </ChatContextProvider>
          </HttpProvider>
        </ThemeProvider>
      </I18nProvider>
    )
    const { container } = render(wrap(<ChatPanel projectId="proj-commit" agentName="Synthase" />))
    await waitFor(() => expect(container.textContent).toContain('hi'))

    const input = container.querySelector('[data-mol-chat-input]') as HTMLTextAreaElement
    expect(input).not.toBeNull()
    fireEvent.change(input, { target: { value: '/commit' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    // The local card from the commit response.
    await waitFor(() => expect(commitCards(container)).toHaveLength(1))

    // The network comes back → the chat reconciles against the server transcript, which
    // now carries the persisted record for the same commit.
    const loadsBefore = onLoadHistory.mock.calls.length
    window.dispatchEvent(new Event('online'))
    await waitFor(() => expect(onLoadHistory.mock.calls.length).toBeGreaterThan(loadsBefore))
    await waitFor(() => expect(container.textContent).not.toContain('Committing'))

    // This is the bug: the local card and the persisted record both rendered.
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(commitCards(container)).toHaveLength(1)
  })
})
