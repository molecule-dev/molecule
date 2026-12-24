/**
 * React's `chat:auto-check` region of ChatPanel.tsx: the deferred post-response
 * auto-check countdown (auto-lint + typecheck), its abortable verify request,
 * and its auto-fix / pending-files hand-off.
 *
 * When the backend defers verification (`deferVerification=1`), it emits a
 * `verification_pending` event when the turn finishes. This slice arms the
 * shared `autoCheckReducer` state machine from
 * `@molecule/app-ide-panel-logic/panels`, ticks once a second while counting
 * and unpaused (and while no turn is streaming), and fires
 * `POST /projects/:id/verify` when the status transitions to `running`.
 * Starting a new turn (`isLoading`) or clicking Cancel aborts any in-flight
 * request and resets to idle.
 *
 * @module
 */

import {
  computed,
  DestroyRef,
  inject,
  Injectable,
  Injector,
  signal,
  untracked,
} from '@angular/core'

import type { AutoCheckAction, AutoCheckState } from '@molecule/app-ide-panel-logic/panels'
import { AUTO_CHECK_IDLE, autoCheckReducer } from '@molecule/app-ide-panel-logic/panels'

import { ChatAutoFix } from './chat-auto-fix.slice.js'
import { ChatChat } from './chat-chat.slice.js'
import { ChatGit } from './chat-git.slice.js'
import { ChatInnerState, registerChatEffect } from './chat-inner-state.js'

/** Response shape returned by `POST /projects/:id/verify`. */
interface VerifyResponse {
  /** Verification outcome. */
  status: 'ok' | 'error' | 'skipped'
  /** Combined lint/typecheck error output when `status === 'error'`. */
  output?: string
  /** Error categories reported by the verifier. */
  categories?: string[]
  /** Workspace paths affected by verification. */
  changedPaths?: string[]
}

/** The identifiers other slices and sections read from the `chat:auto-check` slice. */
export interface ChatAutoCheckSlice {
  /** React's mount I/O for the region (none outside its registered effects). */
  mount(): void

  /** React's `#effect chat:auto-check:<n>` entry points, at React's positions. */
  readonly effects: { 1: () => void; 2: () => void; 3: () => void }

  /** Current auto-check state machine snapshot. */
  readonly autoCheck: () => AutoCheckState
  /** Dispatches one auto-check reducer action. */
  readonly dispatchAutoCheck: (action: AutoCheckAction) => void
  /** Cancels any pending countdown and aborts any in-flight verify request. */
  readonly cancelAutoCheck: () => void
}

/** React's `chat:auto-check` slice: the deferred verification countdown and runner. */
@Injectable()
export class ChatAutoCheck implements ChatAutoCheckSlice {
  /** The shared state, read for the live `projectId` and HTTP client. */
  private readonly state = inject(ChatInnerState)

  /** The element injector `registerChatEffect` registers effects in. */
  private readonly injector = inject(Injector)

  /** Cleans up timers and aborts any in-flight verify on unmount. */
  private readonly destroyRef = inject(DestroyRef)

  /** React's `useReducer(autoCheckReducer, AUTO_CHECK_IDLE)` state. */
  readonly autoCheck = signal<AutoCheckState>(AUTO_CHECK_IDLE)

  /** Active `AbortController` for an in-flight `POST /verify`, or `null`. */
  private autoCheckAbortController: AbortController | null = null

  /** Active one-second countdown interval, or `null`. */
  private autoCheckInterval: ReturnType<typeof setInterval> | null = null

  /** Current lifecycle status, tracked independently of remaining seconds. */
  private readonly status = computed(() => this.autoCheck().status)

  /** Whether the countdown is paused, tracked independently of remaining seconds. */
  private readonly paused = computed(() => this.autoCheck().paused)

  /** Files modified in the turn that armed the check. */
  private readonly changedPaths = computed(() => this.autoCheck().changedPaths)

  /** Whether the workspace is in imported-repo integration mode. */
  private readonly integrationMode = computed(() => this.autoCheck().integrationMode)

  /** Conversation id associated with the armed check, if any. */
  private readonly conversationId = computed(() => this.autoCheck().conversationId)

  /** Cleans up the countdown interval and aborts any in-flight verify on unmount. */
  constructor() {
    this.destroyRef.onDestroy(() => {
      this.clearAutoCheckInterval()
      this.autoCheckAbortController?.abort()
      this.autoCheckAbortController = null
    })
  }

  /** React's mount I/O for the region: none outside its registered effects. */
  mount(): void {}

  /** Dispatches one auto-check reducer action (React's `dispatchAutoCheck`). */
  readonly dispatchAutoCheck = (action: AutoCheckAction): void => {
    this.autoCheck.update((state) => autoCheckReducer(state, action))
  }

  /** Cancels any pending countdown and aborts any in-flight verify request. */
  readonly cancelAutoCheck = (): void => {
    this.clearAutoCheckInterval()
    this.autoCheckAbortController?.abort()
    this.autoCheckAbortController = null
    this.dispatchAutoCheck({ type: 'cancel' })
  }

  /** React's `#effect chat:auto-check:<n>` ledger, registered at its positions. */
  readonly effects = {
    1: (): void => {
      // Cancel any pending or running deferred check as soon as a new turn starts,
      // so sending a follow-up message never waits on background lint/typecheck.
      registerChatEffect(this.injector, () => {
        const isLoading = this.state.slice(ChatChat).isLoading()
        if (!isLoading) return
        untracked(() => this.cancelAutoCheck())
      })
    },
    2: (): void => {
      // Tick once per second while counting, unpaused, and idle between turns.
      registerChatEffect(this.injector, () => {
        const status = this.status()
        const paused = this.paused()
        const chat = this.state.slice(ChatChat)
        const isLoading = chat.isLoading()
        const isRemoteStreaming = chat.isRemoteStreaming()
        this.clearAutoCheckInterval()
        if (status !== 'counting' || paused || isLoading || isRemoteStreaming) return
        this.autoCheckInterval = setInterval(() => this.onAutoCheckSecond(), 1000)
      })
    },
    3: (): void => {
      // Trigger the deferred verify request whenever status transitions to `running`.
      registerChatEffect(this.injector, () => {
        const status = this.status()
        const changedPaths = this.changedPaths()
        const integrationMode = this.integrationMode()
        const conversationId = this.conversationId()
        if (status !== 'running') return
        untracked(() => {
          void this.runDeferredVerify(changedPaths, integrationMode, conversationId)
        })
      })
    },
  }

  /** Clears the active countdown interval, if any. */
  private clearAutoCheckInterval(): void {
    if (this.autoCheckInterval) {
      clearInterval(this.autoCheckInterval)
      this.autoCheckInterval = null
    }
  }

  /** One second of the countdown has elapsed. */
  private onAutoCheckSecond(): void {
    const state = this.autoCheck()
    const chat = this.state.slice(ChatChat)
    if (
      state.status !== 'counting' ||
      state.paused ||
      chat.isLoading() ||
      chat.isRemoteStreaming()
    ) {
      return
    }
    this.dispatchAutoCheck({ type: 'tick' })
  }

  /**
   * Executes `POST /projects/:id/verify` and feeds the outcome into `ChatAutoFix`
   * and `ChatGit.fetchPendingFiles()`.
   *
   * @param paths - Workspace paths modified in the turn.
   * @param integrationMode - Whether the workspace is in imported-repo integration mode.
   * @param convId - Optional conversation id associated with the turn.
   */
  private async runDeferredVerify(
    paths: string[],
    integrationMode: boolean,
    convId?: string,
  ): Promise<void> {
    this.autoCheckAbortController?.abort()
    const controller = new AbortController()
    this.autoCheckAbortController = controller
    const projectId = this.state.props().projectId
    try {
      const res = await this.state.env.http.post<VerifyResponse>(
        `/projects/${projectId}/verify`,
        {
          changedPaths: paths,
          integrationMode,
          ...(convId ? { conversationId: convId } : {}),
        },
        { signal: controller.signal },
      )
      if (controller.signal.aborted) return
      this.autoCheckAbortController = null
      this.dispatchAutoCheck({ type: 'done' })
      const autoFix = this.state.slice(ChatAutoFix)
      if (res.data.status === 'error' && res.data.output) {
        autoFix.dispatchAutoFix({
          type: 'verificationResult',
          status: 'error',
          output: res.data.output,
          categories: res.data.categories ?? [],
          changedPaths: res.data.changedPaths ?? paths,
          applyingPushed: false,
        })
        autoFix.dispatchAutoFix({ type: 'done' })
      } else if (res.data.status === 'ok') {
        autoFix.dispatchAutoFix({
          type: 'verificationResult',
          status: 'ok',
          applyingPushed: false,
        })
        void this.injector.get(ChatGit, null)?.fetchPendingFiles()
      }
    } catch (_error) {
      if (controller.signal.aborted) return
      this.autoCheckAbortController = null
      this.dispatchAutoCheck({ type: 'done' })
    }
  }
}
