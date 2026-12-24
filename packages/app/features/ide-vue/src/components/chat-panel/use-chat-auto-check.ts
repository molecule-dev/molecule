/**
 * `chat:auto-check`: deferred post-response auto-check countdown (auto-lint
 * and typecheck), ported from React's `chat:auto-check` region.
 *
 * The pure state machine lives in `@molecule/app-ide-panel-logic/panels`. This
 * slice owns the countdown interval, cancellation on a new turn or unmount,
 * the `AbortController` for the in-flight `POST /projects/:id/verify` request,
 * and feeding the verification result back into `chat:auto-fix` and `chat:git`.
 *
 * @module
 */

import { onMounted, onUnmounted, type Ref, ref, watch } from 'vue'

import {
  AUTO_CHECK_IDLE,
  type AutoCheckAction,
  autoCheckReducer,
  type AutoCheckState,
} from '@molecule/app-ide-panel-logic/panels'
import { getLogger } from '@molecule/app-logger'

import type { ChatCtx, ChatEffect, MutableRef, SetState } from './context.js'

const logger = getLogger('chat-panel')

/** What the `chat:auto-check` slice exposes. */
export interface ChatAutoCheckSlice {
  /** The auto-check state machine's current state. */
  readonly autoCheck: Ref<AutoCheckState>
  /** Dispatches one auto-check reducer action. */
  readonly dispatchAutoCheck: (action: AutoCheckAction) => void
  /** The delay last read from / written to the project, in seconds. */
  readonly autoCheckPersistedRef: MutableRef<number>
  /** Records that the persisted auto-check delay was read. */
  readonly setAutoCheckLoaded: SetState<boolean>
  /** Cancels any active countdown and aborts an in-flight verify request. */
  readonly cancelAutoCheck: () => void
  /** The region's effects, in React's order. */
  readonly effects: {
    /** `#effect chat:auto-check:1`: cancels when a new turn starts. */
    readonly 1: ChatEffect
    /** `#effect chat:auto-check:2`: aborts any in-flight verify on unmount. */
    readonly 2: ChatEffect
    /** `#effect chat:auto-check:3`: ticks the 1s countdown while active. */
    readonly 3: ChatEffect
    /** `#effect chat:auto-check:4`: runs deferred verify when status is `running`. */
    readonly 4: ChatEffect
    /** `#effect chat:auto-check:5`: debounced persistence of `autoCheckSeconds`. */
    readonly 5: ChatEffect
  }
}

/**
 * Builds the `chat:auto-check` slice.
 *
 * @param ctx - The panel context (HTTP, props, chat, auto-fix, and git slices).
 * @returns The auto-check slice.
 */
export function createChatAutoCheck(ctx: ChatCtx): ChatAutoCheckSlice {
  const autoCheck = ref<AutoCheckState>(AUTO_CHECK_IDLE)
  const autoCheckLoaded = ref(false)
  const setAutoCheckLoaded: SetState<boolean> = (value) => {
    autoCheckLoaded.value = typeof value === 'function' ? value(autoCheckLoaded.value) : value
  }
  const autoCheckPersistedRef: MutableRef<number> = { current: AUTO_CHECK_IDLE.delaySeconds }
  const autoCheckPatchTimerRef: MutableRef<ReturnType<typeof setTimeout> | null> = {
    current: null,
  }
  const autoCheckAbortRef: MutableRef<AbortController | null> = { current: null }

  /**
   * Applies one reducer action to the auto-check state.
   *
   * @param action - The action to apply.
   */
  const dispatchAutoCheck = (action: AutoCheckAction): void => {
    autoCheck.value = autoCheckReducer(autoCheck.value, action)
  }

  /** Cancels any pending countdown and aborts an in-flight verification request. */
  const cancelAutoCheck = (): void => {
    autoCheckAbortRef.current?.abort()
    autoCheckAbortRef.current = null
    dispatchAutoCheck({ type: 'cancel' })
    // Never auto-commit unchecked code after cancelling auto-check.
    ctx.autoCommit?.dispatchAutoCommit({ type: 'cancel' })
  }

  /** One second of the countdown has passed. */
  const onAutoCheckSecond = (): void => {
    const state = autoCheck.value
    if (
      state.status !== 'counting' ||
      state.paused ||
      ctx.chat.isLoading.value ||
      ctx.chat.isRemoteStreaming.value
    ) {
      return
    }
    dispatchAutoCheck({ type: 'tick' })
  }

  /**
   * Calls the deferred verification endpoint and routes any error/ok outcome
   * into the auto-fix state machine and pending-files refresh.
   *
   * @param paths - Files modified during the turn.
   * @param integrationMode - Whether the project is in integration mode.
   * @param convId - Optional conversation id associated with the turn.
   * @returns A promise settled once the verification request finishes or aborts.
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
        void ctx.git?.fetchPendingFiles()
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
    autoCheck,
    dispatchAutoCheck,
    autoCheckPersistedRef,
    setAutoCheckLoaded,
    cancelAutoCheck,
    effects: {
      1: () => {
        // Cancel any pending or running deferred check as soon as a new turn starts,
        // so sending a follow-up message never waits on background lint/typecheck.
        // Sync flush ensures the cancel runs when isLoading flips true, before any
        // stream event from the new turn can arm a fresh countdown.
        onMounted(() => {
          if (ctx.chat.isLoading.value) cancelAutoCheck()
        })
        watch(
          () => ctx.chat.isLoading.value,
          (loading) => {
            if (!loading) return
            cancelAutoCheck()
          },
          { flush: 'sync' },
        )
      },
      2: () => {
        // Cleanup any in-flight deferred verify on unmount.
        onUnmounted(() => {
          autoCheckAbortRef.current?.abort()
          autoCheckAbortRef.current = null
        })
      },
      3: () => {
        let interval: ReturnType<typeof setInterval> | null = null

        /** Stops the countdown interval, if one is active. */
        const stop = (): void => {
          if (interval !== null) {
            clearInterval(interval)
            interval = null
          }
        }

        /** Syncs the 1s countdown interval with the current auto-check and stream state. */
        const sync = (): void => {
          stop()
          const state = autoCheck.value
          if (
            state.status !== 'counting' ||
            state.paused ||
            ctx.chat.isLoading.value ||
            ctx.chat.isRemoteStreaming.value
          ) {
            return
          }
          interval = setInterval(onAutoCheckSecond, 1000)
        }

        onMounted(sync)
        watch(
          [
            () => autoCheck.value.status,
            () => autoCheck.value.paused,
            () => ctx.chat.isLoading.value,
            () => ctx.chat.isRemoteStreaming.value,
          ],
          sync,
          { flush: 'post' },
        )
        onUnmounted(stop)
      },
      4: () => {
        /** Triggers deferred verification whenever the reducer enters `running`. */
        const trigger = (): void => {
          const state = autoCheck.value
          if (state.status !== 'running') return
          void runDeferredVerify(state.changedPaths, state.integrationMode, state.conversationId)
        }

        onMounted(trigger)
        watch(
          [
            () => autoCheck.value.status,
            () => autoCheck.value.changedPaths,
            () => autoCheck.value.integrationMode,
            () => autoCheck.value.conversationId,
          ],
          trigger,
          { flush: 'post' },
        )
      },
      5: () => {
        // Persist the auto-check delay (debounced) so it survives a reload/reconnect.
        // Gated until the settings load resolves, never for a viewer, and
        // skipping the value that load just hydrated.
        watch(
          [
            () => autoCheck.value.delaySeconds,
            autoCheckLoaded,
            () => ctx.env.http,
            () => ctx.props.projectId,
            () => ctx.props.canEdit,
          ],
          (_changes, _previous, onCleanup) => {
            onCleanup(() => {
              if (autoCheckPatchTimerRef.current) {
                clearTimeout(autoCheckPatchTimerRef.current)
                autoCheckPatchTimerRef.current = null
              }
            })
            if (!autoCheckLoaded.value) return
            if (ctx.props.canEdit === false) return
            const seconds = autoCheck.value.delaySeconds
            if (autoCheckPersistedRef.current === seconds) return
            autoCheckPatchTimerRef.current = setTimeout(() => {
              autoCheckPatchTimerRef.current = null
              autoCheckPersistedRef.current = seconds
              ctx.env.http
                .patch(`/projects/${ctx.props.projectId}`, {
                  settings: { autoCheckSeconds: seconds },
                })
                .catch((error: unknown) => {
                  logger.warn('Failed to persist auto-check delay to server', { error })
                })
            }, 500)
          },
          { flush: 'post' },
        )
      },
    },
  }
}
