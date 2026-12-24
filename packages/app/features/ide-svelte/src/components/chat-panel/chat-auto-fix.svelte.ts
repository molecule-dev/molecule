/**
 * React's two `chat:auto-fix` regions of ChatPanel.tsx (lines 596–625 and
 * 746–797): the verification auto-fix countdown and the deferred pending
 * message.
 *
 * The countdown is one pure state machine from
 * `@molecule/app-ide-panel-logic/panels` (`autoFixCountdownReducer`): it holds
 * the pending verification errors and, once the turn ends, arms a three-second
 * countdown. The component owns the side effects — the one-second interval, and
 * the fix message the last second sends (automatic, never from a read-only
 * client). The interval restarts on every second the countdown moves and
 * whenever it pauses or resumes; nothing else about the countdown changes the
 * timer, exactly as React's dependency array says.
 *
 * @module
 */

import { untrack } from 'svelte'

import {
  AUTO_CHECK_IDLE,
  AUTO_FIX_IDLE,
  type AutoCheckAction,
  autoCheckReducer,
  type AutoCheckState,
  type AutoFixAction,
  type AutoFixCountdown,
  autoFixCountdownReducer,
  type AutoFixState,
} from '@molecule/app-ide-panel-logic/panels'
import { getLogger } from '@molecule/app-logger'

import type { ChatSetState } from './chat-popups.svelte.js'
import type { ChatContext, ChatSendMessage, MutableRef } from './context.svelte.js'

/** The package logger (the same channel the rest of the panel logs on). */
const logger = getLogger('chat-panel')

/** The identifiers other slices and sections read from the `chat:auto-fix` slice. */
export interface ChatAutoFixSlice {
  /** The countdown, or null when nothing is armed. */
  readonly autoFixCountdown: AutoFixCountdown | null
  /** Arms, ticks, pauses or clears the countdown. */
  readonly dispatchAutoFix: (action: AutoFixAction) => void
  /** Deferred post-response auto-check countdown state. */
  readonly autoCheck: AutoCheckState
  /** Hydrates, arms, ticks, pauses, resumes, starts, completes or cancels auto-check. */
  readonly dispatchAutoCheck: (action: AutoCheckAction) => void
  /** Marks the persisted auto-check delay as loaded (the PATCH is gated on it). */
  readonly setAutoCheckLoaded: ChatSetState<boolean>
  /** The auto-check delay last persisted (or hydrated) to the server. */
  readonly autoCheckPersistedRef: MutableRef<number>
  /** Cancels any pending or running deferred auto-check and aborts its request. */
  readonly cancelAutoCheck: () => void
  /** The message deferred until the running turn ends. */
  readonly deferredPendingRef: MutableRef<string | null>
  /** Whether the deferred message suppresses its user bubble. */
  readonly deferredPendingSuppressRef: MutableRef<boolean>
  /** Whether the deferred message was directly requested by the user. */
  readonly deferredPendingUserInitiatedRef: MutableRef<boolean>
  /** The latest `sendMessage`, filled once the chat slice exists. */
  readonly sendMessageRef: MutableRef<ChatSendMessage | null>
  /** Pauses the countdowns when the user starts typing. */
  readonly handleAutoFixPauseOnInput: () => void

  /** React's mount I/O for the region: none; it declares state, refs and effects. */
  mount(): void

  /** React's `#effect chat:auto-fix:<n>` and `#effect chat:auto-check:<n>` entry points. */
  readonly effects: {
    1: () => void
    2: () => void
    3: () => void
    4: () => void
    5: () => void
    6: () => void
    7: () => void
  }
}

/**
 * Creates the `chat:auto-fix` slice.
 *
 * @param ctx - The shared chat context (the read-only gate the send path reads).
 * @returns The countdown state, the shared refs, the input-pause action and React's two effects.
 */
export function createChatAutoFix(ctx: ChatContext): ChatAutoFixSlice {
  /** React's `autoFixState` — the pending verification and the live countdown. */
  let autoFixState = $state.raw<AutoFixState>(AUTO_FIX_IDLE)
  /** Deferred post-response auto-check countdown (auto-lint + typecheck). */
  let autoCheck = $state.raw<AutoCheckState>(AUTO_CHECK_IDLE)
  /** Gates the persistence PATCH until the initial project settings load settles. */
  let autoCheckLoaded = $state(false)
  /** The auto-check delay believed to be persisted on the server. */
  const autoCheckPersistedRef: MutableRef<number> = { current: AUTO_CHECK_IDLE.delaySeconds }
  /** Pending debounced PATCH timer for `settings.autoCheckSeconds`. */
  const autoCheckPatchTimerRef: MutableRef<ReturnType<typeof setTimeout> | null> = {
    current: null,
  }
  /** In-flight deferred verify abort controller, or null when idle. */
  const autoCheckAbortRef: MutableRef<AbortController | null> = { current: null }
  /** React's `autoFixIntervalRef` — the one-second ticker, or null when idle. */
  const autoFixIntervalRef: MutableRef<ReturnType<typeof setInterval> | null> = { current: null }
  /** React's `deferredPendingRef` — a message deferred until streaming ends. */
  const deferredPendingRef: MutableRef<string | null> = { current: null }
  /** React's `deferredPendingSuppressRef` — the deferred message's bubble gate. */
  const deferredPendingSuppressRef: MutableRef<boolean> = { current: false }
  /** React's `deferredPendingUserInitiatedRef` — the deferred message's intent. */
  const deferredPendingUserInitiatedRef: MutableRef<boolean> = { current: false }
  /** React's `sendMessageRef` — filled once the chat slice exists. */
  const sendMessageRef: MutableRef<ChatSendMessage | null> = { current: null }

  /**
   * Applies one reducer action to the countdown state.
   *
   * @param action - The action to apply.
   */
  const dispatchAutoFix = (action: AutoFixAction): void => {
    autoFixState = autoFixCountdownReducer(autoFixState, action)
  }

  /**
   * Applies one reducer action to the deferred auto-check state.
   *
   * @param action - The action to apply.
   */
  const dispatchAutoCheck = (action: AutoCheckAction): void => {
    autoCheck = autoCheckReducer(autoCheck, action)
  }

  /** Sets whether the persisted auto-check delay has finished loading. */
  const setAutoCheckLoaded: ChatSetState<boolean> = (value) => {
    autoCheckLoaded = typeof value === 'function' ? value(autoCheckLoaded) : value
  }

  /** Cancels any pending or running deferred check and aborts its request. */
  const cancelAutoCheck = (): void => {
    autoCheckAbortRef.current?.abort()
    autoCheckAbortRef.current = null
    dispatchAutoCheck({ type: 'cancel' })
    // Never auto-commit unchecked code after cancelling auto-check.
    ctx.autoCommit?.dispatchAutoCommit({ type: 'cancel' })
  }

  // React's two effect-2 dependencies, as derived cells: a derived re-notifies
  // only when ITS value changed, so an unrelated reducer update (the pending
  // errors) leaves the one-second timer running, exactly as React's
  // `[autoFixPaused, autoFixSecondsLeft]` array does.
  const autoFixPaused = $derived(autoFixState.countdown?.paused)
  const autoFixSecondsLeft = $derived(autoFixState.countdown?.secondsLeft)
  const autoCheckStatus = $derived(autoCheck.status)
  const autoCheckPaused = $derived(autoCheck.paused)
  const autoCheckChangedPaths = $derived(autoCheck.changedPaths)
  const autoCheckIntegrationMode = $derived(autoCheck.integrationMode)
  const autoCheckConversationId = $derived(autoCheck.conversationId)

  /** Clears the ticking interval, if one is running. */
  const clearAutoFixInterval = (): void => {
    if (autoFixIntervalRef.current) {
      clearInterval(autoFixIntervalRef.current)
      autoFixIntervalRef.current = null
    }
  }

  // One second of the countdown has passed. The last second sends the fix message.
  const onAutoFixSecond = (): void => {
    const countdown = autoFixState.countdown
    if (!countdown || countdown.paused) return
    if (countdown.secondsLeft > 1) {
      dispatchAutoFix({ type: 'tick' })
      return
    }
    dispatchAutoFix({ type: 'tick' })
    // An autonomous agent-turn dispatch never fires from a read-only client.
    if (ctx.props.canEdit === false) return
    sendMessageRef.current?.(`Fix these issues:\n\n${countdown.output}`, undefined, {
      automatic: true,
    })
  }

  // One second of the deferred auto-check countdown has passed.
  const onAutoCheckSecond = (): void => {
    if (
      autoCheck.status !== 'counting' ||
      autoCheck.paused ||
      ctx.chat.isLoading ||
      ctx.chat.isRemoteStreaming
    ) {
      return
    }
    dispatchAutoCheck({ type: 'tick' })
  }

  /**
   * Runs `POST /projects/:id/verify` when the deferred countdown completes or
   * the user clicks "Check now", feeding errors or clean results into auto-fix.
   *
   * @param paths - Workspace-relative changed file paths to verify.
   * @param integrationMode - Whether the project is in imported-repo integration mode.
   * @param convId - Optional conversation id associated with the turn.
   */
  const runDeferredVerify = async (
    paths: string[],
    integrationMode: boolean,
    convId?: string,
  ): Promise<void> => {
    autoCheckAbortRef.current?.abort()
    const controller = new AbortController()
    autoCheckAbortRef.current = controller
    try {
      const res = await ctx.env.http.post<{
        status: 'ok' | 'error' | 'skipped'
        output?: string
        categories?: string[]
        changedPaths?: string[]
      }>(
        `/projects/${ctx.props.projectId}/verify`,
        {
          changedPaths: paths,
          integrationMode,
          ...(convId ? { conversationId: convId } : {}),
        },
        { signal: controller.signal },
      )
      if (controller.signal.aborted) return
      autoCheckAbortRef.current = null
      dispatchAutoCheck({ type: 'done' })
      if (res.data.status === 'error' && res.data.output) {
        ctx.autoCommit?.dispatchAutoCommit({ type: 'cancel' })
        dispatchAutoFix({
          type: 'verificationResult',
          status: 'error',
          output: res.data.output,
          categories: res.data.categories ?? [],
          changedPaths: res.data.changedPaths ?? paths,
          applyingPushed: false,
        })
        dispatchAutoFix({ type: 'done' })
      } else if (res.data.status === 'ok' || res.data.status === 'skipped') {
        dispatchAutoFix({ type: 'verificationResult', status: 'ok', applyingPushed: false })
        void ctx.git.fetchPendingFiles()
        // Checks succeeded: now arm and start the auto-commit countdown.
        if (ctx.props.canEdit !== false) {
          ctx.autoCommit?.dispatchAutoCommit({ type: 'reset' })
        }
      } else {
        ctx.autoCommit?.dispatchAutoCommit({ type: 'cancel' })
      }
    } catch (_error) {
      if (controller.signal.aborted) return
      autoCheckAbortRef.current = null
      dispatchAutoCheck({ type: 'done' })
      ctx.autoCommit?.dispatchAutoCommit({ type: 'cancel' })
    }
  }

  return {
    get autoFixCountdown(): AutoFixCountdown | null {
      return autoFixState.countdown
    },
    dispatchAutoFix,
    get autoCheck(): AutoCheckState {
      return autoCheck
    },
    dispatchAutoCheck,
    setAutoCheckLoaded,
    autoCheckPersistedRef,
    cancelAutoCheck,
    deferredPendingRef,
    deferredPendingSuppressRef,
    deferredPendingUserInitiatedRef,
    sendMessageRef,
    handleAutoFixPauseOnInput(): void {
      // Auto-pause countdowns when the user starts typing.
      dispatchAutoFix({ type: 'pause' })
      dispatchAutoCheck({ type: 'pause' })
    },
    mount(): void {
      // React's region declares state, refs and effects; there is no mount I/O.
    },
    effects: {
      1: (): void => {
        // Clear the countdown interval on unmount (React's cleanup-only effect).
        $effect(() => {
          return () => {
            clearAutoFixInterval()
          }
        })
      },
      2: (): void => {
        $effect(() => {
          // React's dependencies are exactly the pause flag and the seconds left.
          const paused = autoFixPaused
          const secondsLeft = autoFixSecondsLeft
          clearAutoFixInterval()
          if (secondsLeft === undefined || paused || secondsLeft <= 0) return

          autoFixIntervalRef.current = setInterval(onAutoFixSecond, 1000)

          return () => {
            clearAutoFixInterval()
          }
        })
      },
      3: (): void => {
        // Cancel any pending or running deferred check as soon as a new turn starts,
        // so sending a follow-up message never waits on background lint/typecheck.
        $effect(() => {
          if (!ctx.chat.isLoading) return
          untrack(() => cancelAutoCheck())
        })
      },
      4: (): void => {
        // Cleanup any in-flight deferred verify on unmount.
        $effect(() => {
          return () => {
            autoCheckAbortRef.current?.abort()
            autoCheckAbortRef.current = null
          }
        })
      },
      5: (): void => {
        $effect(() => {
          const status = autoCheckStatus
          const paused = autoCheckPaused
          const loading = ctx.chat.isLoading
          const remoteStreaming = ctx.chat.isRemoteStreaming
          if (status !== 'counting' || paused || loading || remoteStreaming) return
          const id = setInterval(onAutoCheckSecond, 1000)
          return () => clearInterval(id)
        })
      },
      6: (): void => {
        $effect(() => {
          const status = autoCheckStatus
          const changedPaths = autoCheckChangedPaths
          const integrationMode = autoCheckIntegrationMode
          const conversationId = autoCheckConversationId
          if (status !== 'running') return
          untrack(() => {
            void runDeferredVerify(changedPaths, integrationMode, conversationId)
          })
        })
      },
      7: (): void => {
        // Persist the auto-check delay (debounced) so it survives a reload/reconnect.
        $effect(() => {
          const loaded = autoCheckLoaded
          const canEdit = ctx.props.canEdit
          const seconds = autoCheck.delaySeconds
          const projectId = ctx.props.projectId
          const http = ctx.env.http
          if (!loaded) return
          if (canEdit === false) return
          if (autoCheckPersistedRef.current === seconds) return
          if (autoCheckPatchTimerRef.current) clearTimeout(autoCheckPatchTimerRef.current)
          autoCheckPatchTimerRef.current = setTimeout(() => {
            autoCheckPatchTimerRef.current = null
            autoCheckPersistedRef.current = seconds
            http
              .patch(`/projects/${projectId}`, { settings: { autoCheckSeconds: seconds } })
              .catch((error) => {
                logger.warn('Failed to persist auto-check delay to server', { error })
              })
          }, 500)
          return () => {
            if (autoCheckPatchTimerRef.current) clearTimeout(autoCheckPatchTimerRef.current)
          }
        })
      },
    },
  }
}
