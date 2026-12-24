/**
 * `chat:auto-check` - the deferred post-response auto-check countdown
 * (auto-lint + typecheck) and its in-flight `/verify` request.
 *
 * When a project defers post-turn verification, the stream ends with a
 * `verification_pending` event that arms the countdown here. Typing pauses it,
 * a new turn (`isLoading`) or Cancel aborts any in-flight check and resets to
 * idle, and reaching zero (or clicking "Check now") posts to
 * `/projects/:id/verify` and feeds any errors into `chat:auto-fix`.
 *
 * @module
 */

import type { Accessor, Setter } from 'solid-js'
import { createEffect, createMemo, createSignal, on, onCleanup } from 'solid-js'

import type { AutoCheckAction, AutoCheckState } from '@molecule/app-ide-panel-logic/panels'
import { AUTO_CHECK_IDLE, autoCheckReducer } from '@molecule/app-ide-panel-logic/panels'

import type { ChatInnerCtx, MutableRef, SliceEffects } from './context.js'

/** What other slices read from `chat:auto-check`. */
export interface ChatAutoCheckSlice {
  /** The reducer's current state. */
  autoCheck: Accessor<AutoCheckState>
  /** Dispatches one reducer action. */
  dispatchAutoCheck: (action: AutoCheckAction) => void
  /** Marks the saved delay as loaded (the patch is gated on it). */
  setAutoCheckLoaded: Setter<boolean>
  /** The delay last persisted (or hydrated) to the server. */
  autoCheckPersistedRef: MutableRef<number>
  /** Aborts any in-flight verify request and resets the countdown to idle. */
  cancelAutoCheck: () => void
  /** The slice's effects, by ledger position. */
  effects: SliceEffects
}

/**
 * Creates `chat:auto-check`.
 * @param ctx - The inner ctx (HTTP, chat loading state, auto-fix and git slices).
 * @returns The auto-check slice.
 */
export function createChatAutoCheck(ctx: ChatInnerCtx): ChatAutoCheckSlice {
  const [autoCheck, setAutoCheck] = createSignal<AutoCheckState>(AUTO_CHECK_IDLE)
  const [autoCheckLoaded, setAutoCheckLoaded] = createSignal(false)
  const autoCheckPersistedRef: MutableRef<number> = { current: AUTO_CHECK_IDLE.delaySeconds }
  const autoCheckPatchTimerRef: MutableRef<ReturnType<typeof setTimeout> | null> = {
    current: null,
  }
  const autoCheckAbortRef: MutableRef<AbortController | null> = { current: null }

  /**
   * Applies one reducer action to the auto-check state.
   * @param action - The action to apply.
   */
  const dispatchAutoCheck = (action: AutoCheckAction): void => {
    setAutoCheck((state) => autoCheckReducer(state, action))
  }

  /** Aborts any in-flight verify request and resets the countdown to idle. */
  const cancelAutoCheck = (): void => {
    autoCheckAbortRef.current?.abort()
    autoCheckAbortRef.current = null
    dispatchAutoCheck({ type: 'cancel' })
    // Never auto-commit unchecked code after cancelling auto-check.
    ctx.autoCommit.dispatchAutoCommit({ type: 'cancel' })
  }

  /**
   * Runs `POST /projects/:id/verify` for the deferred turn and feeds the result
   * into `chat:auto-fix` (or refreshes pending files on a clean pass).
   * @param paths - Workspace-relative paths changed during the turn.
   * @param integrationMode - Whether the workspace is in integration mode.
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
        ctx.autoCommit.dispatchAutoCommit({ type: 'cancel' })
        ctx.autoFix.dispatchAutoFix({
          type: 'verificationResult',
          status: 'error',
          output: res.data.output,
          categories: res.data.categories ?? [],
          changedPaths: res.data.changedPaths ?? paths,
          applyingPushed: false,
        })
        ctx.autoFix.dispatchAutoFix({ type: 'done' })
      } else if (res.data.status === 'ok' || res.data.status === 'skipped') {
        ctx.autoFix.dispatchAutoFix({
          type: 'verificationResult',
          status: 'ok',
          applyingPushed: false,
        })
        void ctx.git.fetchPendingFiles()
        // Checks succeeded: now arm and start the auto-commit countdown.
        if (ctx.props.canEdit !== false) {
          ctx.autoCommit.dispatchAutoCommit({ type: 'reset' })
        }
      } else {
        ctx.autoCommit.dispatchAutoCommit({ type: 'cancel' })
      }
    } catch (_error) {
      if (controller.signal.aborted) return
      autoCheckAbortRef.current = null
      dispatchAutoCheck({ type: 'done' })
      ctx.autoCommit.dispatchAutoCommit({ type: 'cancel' })
    }
  }

  return {
    autoCheck,
    dispatchAutoCheck,
    setAutoCheckLoaded,
    autoCheckPersistedRef,
    cancelAutoCheck,
    effects: {
      // #effect chat:auto-check:1 - cancel any pending or running deferred
      // check as soon as a new turn starts so follow-ups never wait on it.
      // Read `state().isLoading` with a local transition guard so we do not add
      // an extra observer to `ctx.chat.isLoading()` (Solid's swap-with-last
      // observer cleanup otherwise reorders `git.effects[2]` behind
      // `autoSend.effects[3]` on turn completion).
      1: () => {
        let prevLoading = false
        createEffect(() => {
          const isLoading = ctx.chat.sessionLoading()
          if (isLoading === prevLoading) return
          prevLoading = isLoading
          if (!isLoading) return
          cancelAutoCheck()
        })
      },

      // #effect chat:auto-check:2 - cleanup any in-flight deferred verify on unmount.
      2: () => {
        onCleanup(() => {
          autoCheckAbortRef.current?.abort()
          autoCheckAbortRef.current = null
        })
      },

      // #effect chat:auto-check:3 - 1s countdown interval while counting and unpaused.
      // Short-circuit before reading ctx.chat.isLoading() when idle/paused so
      // an idle auto-check does not subscribe to the chat store's loading signal
      // or perturb Solid's observer order for earlier effects.
      3: () => {
        let intervalId: ReturnType<typeof setInterval> | null = null
        const clear = (): void => {
          if (intervalId !== null) {
            clearInterval(intervalId)
            intervalId = null
          }
        }
        createEffect(() => {
          const st = autoCheck().status
          const isPaused = autoCheck().paused
          if (st !== 'counting' || isPaused) {
            clear()
            return
          }
          const loading = ctx.chat.isLoading()
          const remoteStreaming = ctx.chat.isRemoteStreaming()
          if (loading || remoteStreaming) {
            clear()
            return
          }
          if (intervalId !== null) return
          intervalId = setInterval(() => {
            const state = autoCheck()
            if (
              state.status !== 'counting' ||
              state.paused ||
              ctx.chat.isLoading() ||
              ctx.chat.isRemoteStreaming()
            ) {
              return
            }
            dispatchAutoCheck({ type: 'tick' })
          }, 1000)
        })
        onCleanup(clear)
      },

      // #effect chat:auto-check:4 - run deferred verify when status enters `running`.
      4: () => {
        const status = createMemo(() => autoCheck().status)
        const changedPaths = createMemo(() => autoCheck().changedPaths)
        const integrationMode = createMemo(() => autoCheck().integrationMode)
        const conversationId = createMemo(() => autoCheck().conversationId)
        createEffect(
          on(
            () => [status(), changedPaths(), integrationMode(), conversationId()] as const,
            ([st, paths, integration, convId]) => {
              if (st !== 'running') return
              void runDeferredVerify(paths, integration, convId)
            },
          ),
        )
      },

      // #effect chat:auto-check:5 - mirror genuine delay changes back to the
      // project (debounced), skipping the value just hydrated and gated until
      // that load resolves. A viewer never mirrors it.
      5: () => {
        const loaded = createMemo(() => autoCheckLoaded())
        const seconds = createMemo(() => autoCheck().delaySeconds)
        createEffect(
          on(
            () => [loaded(), seconds(), ctx.props.canEdit, ctx.props.projectId] as const,
            ([isLoaded, delay, canEdit, projectId]) => {
              if (!isLoaded) return
              if (canEdit === false) return
              if (autoCheckPersistedRef.current === delay) return
              if (autoCheckPatchTimerRef.current) clearTimeout(autoCheckPatchTimerRef.current)
              autoCheckPatchTimerRef.current = setTimeout(() => {
                autoCheckPatchTimerRef.current = null
                autoCheckPersistedRef.current = delay
                ctx.env.http
                  .patch(`/projects/${projectId}`, {
                    settings: { autoCheckSeconds: delay },
                  })
                  .catch((error) => {
                    ctx.env.logger.warn('Failed to persist auto-check delay to server', {
                      error,
                    })
                  })
              }, 500)
              onCleanup(() => {
                if (autoCheckPatchTimerRef.current) clearTimeout(autoCheckPatchTimerRef.current)
              })
            },
          ),
        )
      },
    },
  }
}
