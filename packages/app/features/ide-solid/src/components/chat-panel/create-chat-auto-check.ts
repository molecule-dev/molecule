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

import type { Accessor } from 'solid-js'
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
        ctx.autoFix.dispatchAutoFix({
          type: 'verificationResult',
          status: 'error',
          output: res.data.output,
          categories: res.data.categories ?? [],
          changedPaths: res.data.changedPaths ?? paths,
          applyingPushed: false,
        })
        ctx.autoFix.dispatchAutoFix({ type: 'done' })
      } else if (res.data.status === 'ok') {
        ctx.autoFix.dispatchAutoFix({
          type: 'verificationResult',
          status: 'ok',
          applyingPushed: false,
        })
        void ctx.git.fetchPendingFiles()
      }
    } catch (_error) {
      if (controller.signal.aborted) return
      autoCheckAbortRef.current = null
      dispatchAutoCheck({ type: 'done' })
    }
  }

  return {
    autoCheck,
    dispatchAutoCheck,
    cancelAutoCheck,
    effects: {
      // #effect chat:auto-check:1 - cancel any pending or running deferred
      // check as soon as a new turn starts so follow-ups never wait on it.
      1: () => {
        createEffect(
          on(
            () => ctx.chat.isLoading(),
            (isLoading) => {
              if (!isLoading) return
              cancelAutoCheck()
            },
          ),
        )
      },

      // #effect chat:auto-check:2 - cleanup any in-flight deferred verify on unmount.
      2: () => {
        onCleanup(() => {
          autoCheckAbortRef.current?.abort()
          autoCheckAbortRef.current = null
        })
      },

      // #effect chat:auto-check:3 - 1s countdown interval while counting and unpaused.
      // Memos keep React's value-based deps so ticking `remaining` does not
      // tear down and restart the interval each second.
      3: () => {
        const status = createMemo(() => autoCheck().status)
        const paused = createMemo(() => autoCheck().paused)
        const isLoading = createMemo(() => ctx.chat.isLoading())
        const isRemoteStreaming = createMemo(() => ctx.chat.isRemoteStreaming())
        createEffect(
          on(
            () => [status(), paused(), isLoading(), isRemoteStreaming()] as const,
            ([st, isPaused, loading, remoteStreaming]) => {
              if (st !== 'counting' || isPaused || loading || remoteStreaming) return
              const id = setInterval(() => {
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
              onCleanup(() => clearInterval(id))
            },
          ),
        )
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
    },
  }
}
