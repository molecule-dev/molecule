// @vitest-environment jsdom
/**
 * Deferred post-response auto-check countdown (`autoCheckReducer`), banner,
 * endpoint query parameter, auto-commit hold, and `POST /projects/:id/verify`
 * integration in `@molecule/app-ide-svelte`.
 *
 * @module
 */

import { type Component, flushSync, mount, unmount } from 'svelte'
import { fromStore, writable } from 'svelte/store'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ChatConfig, ChatMessage, ChatProvider } from '@molecule/app-ai-chat'
import type { HttpClient, HttpResponse, RequestConfig } from '@molecule/app-http'
import { createSimpleI18nProvider, setProvider } from '@molecule/app-i18n'
import { setIconSet } from '@molecule/app-icons'
import { setClassMap } from '@molecule/app-ui'
import { classMap } from '@molecule/app-ui-tailwind'

import { createChatAutoCommit } from '../components/chat-panel/chat-auto-commit.svelte.js'
import type { ChatAutoFixSlice } from '../components/chat-panel/chat-auto-fix.svelte.js'
import { createChatAutoFix } from '../components/chat-panel/chat-auto-fix.svelte.js'
import type { ChatChatSlice } from '../components/chat-panel/chat-chat.svelte.js'
import { createChatContextUsage } from '../components/chat-panel/chat-context-usage.svelte.js'
import type { ChatEnvSlice } from '../components/chat-panel/chat-env.svelte.js'
import type { ChatGitSlice } from '../components/chat-panel/chat-git.svelte.js'
import { createChatModels } from '../components/chat-panel/chat-models.svelte.js'
import { createChatSkills } from '../components/chat-panel/chat-skills.svelte.js'
import { createChatSounds } from '../components/chat-panel/chat-sounds.svelte.js'
import { createChatStream } from '../components/chat-panel/chat-stream.svelte.js'
import type { ChatSystemCardsSlice } from '../components/chat-panel/chat-system-cards.svelte.js'
import ChatAutoCheckBanner from '../components/chat-panel/ChatAutoCheckBanner.svelte'
import type { ChatContext, ChatInnerProps } from '../components/chat-panel/context.svelte.js'
import { ChatContext as ChatContextClass } from '../components/chat-panel/context.svelte.js'
import {
  buildChatProvider,
  buildRejectingHttpClient,
  flush,
  makeStorage,
  mountPanel,
  type PanelMount,
  responseOf,
} from './chat-panel-harness.js'
import SliceHarness from './ChatSliceHarness.svelte'
import { buildThemeProvider } from './theme-test-provider.js'

const cleanups: (() => void)[] = []
let mounted: PanelMount | null = null

function buildEnv(http: HttpClient = buildRejectingHttpClient()): ChatEnvSlice {
  const provider = createSimpleI18nProvider('en')
  return {
    t: provider.t,
    locale: 'en',
    cm: classMap,
    http,
    themeMode: 'light',
    isLight: true,
    isNarrow: false,
    isCoarse: false,
    popupMaxHeight: '70vh',
    hasConversation: false,
    conversationId: null,
    conversationIdRef: { current: null },
    transcriptOnly: false,
    shareAllowed: true,
    mount(): void {},
    effects: { 1: () => {} },
  }
}

function buildContext(props: Partial<ChatInnerProps> = {}): ChatContext {
  const innerProps: ChatInnerProps = {
    projectId: 'p1',
    endpoint: '/projects/p1/chat',
    ...props,
  }
  const ctx = new ChatContextClass(() => innerProps)
  ctx.env = buildEnv()
  return ctx
}

function mountSlice(
  http: HttpClient,
  props: Partial<ChatInnerProps>,
  build: (ctx: ChatContext) => void,
): { unmount: () => void } {
  document.body.innerHTML = ''
  const container = document.createElement('div')
  document.body.appendChild(container)
  const innerProps: ChatInnerProps = { projectId: 'p1', endpoint: '/projects/p1/chat', ...props }
  const instance = mount(SliceHarness, {
    target: container,
    props: {
      http,
      chat: buildChatProvider([]),
      theme: buildThemeProvider(),
      props: innerProps,
      build,
    },
  })
  flushSync()
  const handle = {
    unmount: () => {
      void unmount(instance)
      document.body.innerHTML = ''
    },
  }
  cleanups.push(handle.unmount)
  return handle
}

function mountSection(component: Component<{ ctx: ChatContext }>, ctx: ChatContext): HTMLElement {
  document.body.innerHTML = ''
  const container = document.createElement('div')
  document.body.appendChild(container)
  const instance = mount(component, { target: container, props: { ctx } })
  flushSync()
  cleanups.push(() => {
    void unmount(instance)
    document.body.innerHTML = ''
  })
  return container
}

function makeMutableChatSlice(initial: { isLoading?: boolean; isRemoteStreaming?: boolean } = {}): {
  slice: ChatChatSlice
  setLoading: (value: boolean) => void
  setRemoteStreaming: (value: boolean) => void
} {
  const loadingStore = writable(initial.isLoading ?? false)
  const remoteStore = writable(initial.isRemoteStreaming ?? false)
  const loadingState = fromStore(loadingStore)
  const remoteState = fromStore(remoteStore)
  const slice: ChatChatSlice = {
    messages: [],
    get isLoading() {
      return loadingState.current
    },
    get isRemoteStreaming() {
      return remoteState.current
    },
    error: null,
    errorMeta: null,
    mode: 'execute',
    fastMode: false,
    streamingStatus: null,
    backgroundTasks: [],
    taskList: [],
    activePlan: null,
    retryCountdown: null,
    noteRemoteStreamEvent(): void {},
    setMode(): void {},
    setFastMode(): void {},
    async sendMessage(): Promise<void> {},
    cancelRetry(): void {},
    async clearHistory(): Promise<void> {},
    editQueuedMessage(): void {},
    deleteQueuedMessage(): void {},
    clearQueuedForFile(): void {},
    applyRemoteEvent(): void {},
    async reconcileHistory(): Promise<void> {},
    debouncedFetchPendingFilesRef: { current: null },
    liveModelMode: 'execute',
    settingsPatchUrl: () => '/projects/p1',
    async sendLatestMessage(): Promise<void> {},
    handleAbort(): void {},
    handleAskUserResponse(): void {},
    mount(): void {},
    effects: { 1: () => {} },
  }
  return {
    slice,
    setLoading(value: boolean) {
      loadingStore.set(value)
    },
    setRemoteStreaming(value: boolean) {
      remoteStore.set(value)
    },
  }
}

function makeFakeGitSlice(onFetchPendingFiles: () => void): ChatGitSlice {
  return {
    commitState: null,
    setCommitState(): void {},
    pendingFiles: null,
    setPendingFiles(): void {},
    commitBarExpanded: false,
    setCommitBarExpanded(): void {},
    commitCards: [],
    setCommitCards(): void {},
    refreshGitStatus(): void {},
    async fetchPendingFiles(): Promise<void> {
      onFetchPendingFiles()
    },
    async handleFileRevert(): Promise<void> {},
    async handleCommit(): Promise<void> {},
    async handleRevertCommit(): Promise<string | undefined> {
      return undefined
    },
    mount(): void {},
    effects: { 1: () => {}, 2: () => {}, 3: () => {}, 4: () => {} },
  }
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
  setProvider(createSimpleI18nProvider('en'))
  Object.defineProperty(globalThis, 'localStorage', {
    value: makeStorage(),
    configurable: true,
    writable: true,
  })
})

afterEach(() => {
  mounted?.unmount()
  mounted = null
  for (const fn of cleanups.splice(0)) fn()
  vi.useRealTimers()
})

describe('deferVerification endpoint wiring', () => {
  it('appends deferVerification=1 with ? or & when deferVerification is true', async () => {
    const endpoints: string[] = []
    const chat: ChatProvider = {
      name: 'recording',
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
      get: async <T>(url: string): Promise<HttpResponse<T>> => {
        if (url.startsWith('/ai/models')) return responseOf({ models: [], defaults: {} })
        if (url === '/projects/p1') return responseOf({ settings: {} })
        return responseOf({ files: [], conversations: [] })
      },
    }

    mounted = mountPanel({
      http,
      chat,
      projectId: 'p1',
      props: { deferVerification: true },
    })
    await flush()
    expect(endpoints[0]).toBe('/projects/p1/chat?deferVerification=1')

    mounted.unmount()
    endpoints.length = 0

    mounted = mountPanel({
      http,
      chat,
      projectId: 'p1',
      props: { deferVerification: true, conversationId: 'conv-42' },
    })
    await flush()
    expect(endpoints[0]).toBe('/projects/p1/chat?conversationId=conv-42&deferVerification=1')
  })
})

describe('auto-check stream arming, countdown, verify and auto-commit hold', () => {
  it('arms on verification_pending for editors, skips pushed frames and viewers', async () => {
    let autoFix!: ChatAutoFixSlice
    let stream!: ReturnType<typeof createChatStream>
    mountSlice(buildRejectingHttpClient(), {}, (ctx) => {
      ctx.contextUsage = createChatContextUsage(ctx)
      ctx.autoFix = createChatAutoFix(ctx)
      ctx.stream = createChatStream(ctx)
      autoFix = ctx.autoFix
      stream = ctx.stream
    })

    // Pushed teammate frame must not arm.
    stream.applyingPushedRef.current = true
    stream.handleStreamEvent({
      type: 'verification_pending',
      changedPaths: ['src/app.ts'],
      integrationMode: true,
      conversationId: 'c1',
    })
    expect(autoFix.autoCheck.status).toBe('idle')

    // Own stream arms.
    stream.applyingPushedRef.current = false
    stream.handleStreamEvent({
      type: 'verification_pending',
      changedPaths: ['src/app.ts'],
      integrationMode: true,
      conversationId: 'c1',
    })
    expect(autoFix.autoCheck).toEqual({
      delaySeconds: 5,
      status: 'counting',
      remaining: 5,
      paused: false,
      changedPaths: ['src/app.ts'],
      integrationMode: true,
      conversationId: 'c1',
    })

    // Read-only viewer must not arm.
    let viewerAutoFix!: ChatAutoFixSlice
    let viewerStream!: ReturnType<typeof createChatStream>
    mountSlice(buildRejectingHttpClient(), { canEdit: false }, (ctx) => {
      ctx.contextUsage = createChatContextUsage(ctx)
      ctx.autoFix = createChatAutoFix(ctx)
      ctx.stream = createChatStream(ctx)
      viewerAutoFix = ctx.autoFix
      viewerStream = ctx.stream
    })
    viewerStream.handleStreamEvent({
      type: 'verification_pending',
      changedPaths: ['src/app.ts'],
    })
    expect(viewerAutoFix.autoCheck.status).toBe('idle')
  })

  it('ticks down, holds autoCommit, posts /verify, feeds errors into autoFix, and refreshes files on ok', async () => {
    vi.useFakeTimers()
    const verifyPosts: Array<{ url: string; body: unknown; signal?: AbortSignal }> = []
    let nextVerifyResponse: Record<string, unknown> = {
      status: 'error',
      output: 'TS2322: Type string is not assignable to number',
      categories: ['type'],
      changedPaths: ['src/a.ts'],
    }
    const http: HttpClient = {
      ...buildRejectingHttpClient(),
      post: async <T>(
        url: string,
        data?: unknown,
        config?: RequestConfig,
      ): Promise<HttpResponse<T>> => {
        verifyPosts.push({ url, body: data, signal: config?.signal })
        return responseOf(nextVerifyResponse) as HttpResponse<T>
      },
    }

    let pendingFetches = 0
    let autoFix!: ChatAutoFixSlice
    let autoCommit!: ReturnType<typeof createChatAutoCommit>

    mountSlice(http, {}, (ctx) => {
      const chatFake = makeMutableChatSlice()
      ctx.autoFix = createChatAutoFix(ctx)
      ctx.autoCommit = createChatAutoCommit(ctx)
      ctx.chat = chatFake.slice
      ctx.git = makeFakeGitSlice(() => {
        pendingFetches += 1
      })
      autoFix = ctx.autoFix
      autoCommit = ctx.autoCommit
      ctx.autoFix.effects[1]()
      ctx.autoFix.effects[2]()
      ctx.autoFix.effects[3]()
      ctx.autoFix.effects[4]()
      ctx.autoFix.effects[5]()
      ctx.autoFix.effects[6]()
    })

    autoFix.dispatchAutoCheck({ type: 'hydrate', seconds: 2 })
    autoFix.dispatchAutoCheck({
      type: 'arm',
      changedPaths: ['src/a.ts'],
      integrationMode: false,
      conversationId: 'c-9',
    })
    await flush()

    expect(autoFix.autoCheck.status).toBe('counting')
    expect(autoFix.autoCheck.remaining).toBe(2)
    expect(autoCommit.autoCommitHeld).toBe(true)

    // Typing pauses auto-check alongside auto-fix.
    autoFix.handleAutoFixPauseOnInput()
    await flush()
    expect(autoFix.autoCheck.paused).toBe(true)
    await vi.advanceTimersByTimeAsync(3_000)
    await flush()
    expect(autoFix.autoCheck.remaining).toBe(2)
    expect(verifyPosts).toHaveLength(0)

    // Resume and let it count down to running.
    autoFix.dispatchAutoCheck({ type: 'resume' })
    await flush()
    await vi.advanceTimersByTimeAsync(2_000)
    await flush()
    await Promise.resolve()
    await flush()

    expect(verifyPosts).toHaveLength(1)
    expect(verifyPosts[0].url).toBe('/projects/p1/verify')
    expect(verifyPosts[0].body).toEqual({
      changedPaths: ['src/a.ts'],
      integrationMode: false,
      conversationId: 'c-9',
    })
    expect(autoFix.autoCheck.status).toBe('idle')
    expect(autoFix.autoFixCountdown).toEqual({
      output: 'TS2322: Type string is not assignable to number',
      categories: ['type'],
      changedPaths: ['src/a.ts'],
      secondsLeft: 3,
      paused: false,
    })

    // Clear auto-fix and test an ok verification result refreshes pending files.
    autoFix.dispatchAutoFix({ type: 'cancel' })
    nextVerifyResponse = { status: 'ok' }
    autoFix.dispatchAutoCheck({ type: 'arm', changedPaths: ['src/b.ts'] })
    autoFix.dispatchAutoCheck({ type: 'start' })
    await flush()
    await Promise.resolve()
    await flush()

    expect(verifyPosts).toHaveLength(2)
    expect(autoFix.autoCheck.status).toBe('idle')
    expect(autoFix.autoFixCountdown).toBeNull()
    expect(pendingFetches).toBe(1)
    expect(autoCommit.autoCommitHeld).toBe(false)
  })

  it('aborts an in-flight verify request when cancelled', async () => {
    let capturedSignal: AbortSignal | undefined
    const http: HttpClient = {
      ...buildRejectingHttpClient(),
      post: async <T>(
        _url: string,
        _data?: unknown,
        config?: RequestConfig,
      ): Promise<HttpResponse<T>> => {
        capturedSignal = config?.signal
        return new Promise<HttpResponse<T>>(() => {})
      },
    }

    let autoFix!: ChatAutoFixSlice
    mountSlice(http, {}, (ctx) => {
      ctx.autoFix = createChatAutoFix(ctx)
      ctx.chat = makeMutableChatSlice().slice
      ctx.git = makeFakeGitSlice(() => {})
      autoFix = ctx.autoFix
      ctx.autoFix.effects[3]()
      ctx.autoFix.effects[4]()
      ctx.autoFix.effects[5]()
      ctx.autoFix.effects[6]()
    })

    autoFix.dispatchAutoCheck({ type: 'arm', changedPaths: ['src/c.ts'] })
    autoFix.dispatchAutoCheck({ type: 'start' })
    await flush()

    expect(autoFix.autoCheck.status).toBe('running')
    expect(capturedSignal?.aborted).toBe(false)

    autoFix.cancelAutoCheck()
    await flush()

    expect(capturedSignal?.aborted).toBe(true)
    expect(autoFix.autoCheck.status).toBe('idle')
  })

  it('cancels and aborts an in-flight verify when a new turn starts (isLoading becomes true)', async () => {
    let capturedSignal: AbortSignal | undefined
    const http: HttpClient = {
      ...buildRejectingHttpClient(),
      post: async <T>(
        _url: string,
        _data?: unknown,
        config?: RequestConfig,
      ): Promise<HttpResponse<T>> => {
        capturedSignal = config?.signal
        return new Promise<HttpResponse<T>>(() => {})
      },
    }

    let autoFix!: ChatAutoFixSlice
    let setLoading!: (value: boolean) => void
    mountSlice(http, {}, (ctx) => {
      const chatFake = makeMutableChatSlice()
      setLoading = chatFake.setLoading
      ctx.autoFix = createChatAutoFix(ctx)
      ctx.chat = chatFake.slice
      ctx.git = makeFakeGitSlice(() => {})
      autoFix = ctx.autoFix
      ctx.autoFix.effects[3]()
      ctx.autoFix.effects[4]()
      ctx.autoFix.effects[5]()
      ctx.autoFix.effects[6]()
    })

    autoFix.dispatchAutoCheck({ type: 'arm', changedPaths: ['src/d.ts'] })
    autoFix.dispatchAutoCheck({ type: 'start' })
    await flush()

    expect(autoFix.autoCheck.status).toBe('running')
    expect(capturedSignal?.aborted).toBe(false)

    setLoading(true)
    await flush()

    expect(capturedSignal?.aborted).toBe(true)
    expect(autoFix.autoCheck.status).toBe('idle')
  })

  it('hydrates autoCheckSeconds from project settings', async () => {
    const http: HttpClient = {
      ...buildRejectingHttpClient(),
      get: async <T>(url: string): Promise<HttpResponse<T>> => {
        if (url.startsWith('/ai/models')) return responseOf({ models: [], defaults: {} })
        if (url === '/projects/p1') return responseOf({ settings: { autoCheckSeconds: 9 } })
        return responseOf({})
      },
    }

    const fakeSystemCards: ChatSystemCardsSlice = {
      readMessages: () => [],
      addSystemCard(): void {},
      blockDisabledTeamMessage: () => false,
      mount(): void {},
      effects: { 1: () => {}, 2: () => {}, 3: () => {} },
    }

    let autoFix!: ChatAutoFixSlice
    mountSlice(http, {}, (ctx) => {
      ctx.autoFix = createChatAutoFix(ctx)
      ctx.autoCommit = createChatAutoCommit(ctx)
      ctx.chat = makeMutableChatSlice().slice
      ctx.skills = createChatSkills(ctx)
      ctx.stream = createChatStream(ctx)
      ctx.sounds = createChatSounds(ctx)
      ctx.systemCards = fakeSystemCards
      autoFix = ctx.autoFix
      const models = createChatModels(ctx)
      models.effects[2]()
    })
    await flush()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await flush()

    expect(autoFix.autoCheck.delaySeconds).toBe(9)
  })
})

describe('ChatAutoCheckBanner', () => {
  it('renders counting, paused, and running states and drives controls without em-dashes', async () => {
    const ctx = buildContext()
    ctx.autoFix = createChatAutoFix(ctx)
    ctx.autoFix.dispatchAutoCheck({ type: 'hydrate', seconds: 4 })
    ctx.autoFix.dispatchAutoCheck({ type: 'arm', changedPaths: ['src/app.ts'] })

    const container = mountSection(ChatAutoCheckBanner, ctx)
    const banner = container.querySelector('[data-mol-id="chat-autocheck-banner"]') as HTMLElement
    expect(banner).not.toBeNull()
    expect(banner.textContent).toContain('Checking code in 4s...')
    expect(banner.textContent).not.toContain('\u2014')

    const pause = container.querySelector('[data-mol-id="chat-autocheck-pause"]') as HTMLElement
    expect(pause.textContent?.trim()).toBe('Pause')
    pause.click()
    await flush()
    expect(banner.textContent).toContain('Auto-check paused')
    expect(banner.textContent).not.toContain('\u2014')

    const resume = container.querySelector('[data-mol-id="chat-autocheck-resume"]') as HTMLElement
    expect(resume.textContent?.trim()).toBe('Resume')
    resume.click()
    await flush()
    expect(ctx.autoFix.autoCheck.paused).toBe(false)

    const nowBtn = container.querySelector('[data-mol-id="chat-autocheck-now"]') as HTMLElement
    expect(nowBtn.textContent?.trim()).toBe('Check now')
    nowBtn.click()
    await flush()
    expect(ctx.autoFix.autoCheck.status).toBe('running')
    expect(banner.textContent).toContain('Checking code (lint and typecheck)...')
    expect(banner.textContent).not.toContain('\u2014')
    expect(container.querySelector('[data-mol-id="chat-autocheck-now"]')).toBeNull()
    expect(container.querySelector('[data-mol-id="chat-autocheck-pause"]')).toBeNull()

    const cancel = container.querySelector('[data-mol-id="chat-autocheck-cancel"]') as HTMLElement
    cancel.click()
    await flush()
    expect(ctx.autoFix.autoCheck.status).toBe('idle')
    expect(container.querySelector('[data-mol-id="chat-autocheck-banner"]')).toBeNull()
  })
})
