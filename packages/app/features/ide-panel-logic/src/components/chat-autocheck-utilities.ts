/**
 * Pure state machine and helpers backing the post-response auto-check delay
 * countdown (auto-lint + typecheck).
 *
 * When a project has `autoCheckSeconds > 0` (on by default: 5s), the backend
 * finishes the chat stream right after the agent stops editing and emits a
 * `verification_pending` event instead of blocking the response for 15-40s of
 * linting and typechecking. The IDE starts this countdown so the user can keep
 * typing or send a follow-up message immediately:
 *
 * - Typing pauses the countdown (mirroring `autoFixCountdownReducer`).
 * - Sending a new message cancels the countdown (and aborts an in-flight check).
 * - When the countdown hits zero (or the user clicks "Check now"), the IDE runs
 *   `POST /projects/:id/verify` and feeds any errors into the existing auto-fix
 *   flow.
 * - Auto-commit holds while auto-check is counting down or running so the
 *   commit captures formatted, checked files.
 *
 * @module
 */

/** Default delay in seconds before running post-response auto-lint/typecheck. */
export const DEFAULT_AUTO_CHECK_SECONDS = 15

/** State of the post-response auto-check countdown and in-flight run. */
export interface AutoCheckState {
  /** Configured delay in whole seconds (`0` = immediate / server-side). */
  delaySeconds: number
  /** Current lifecycle phase. */
  status: 'idle' | 'counting' | 'running'
  /** Seconds left while `status === 'counting'`; `null` otherwise. */
  remaining: number | null
  /** True when the user started typing and paused the countdown. */
  paused: boolean
  /** Files modified in the turn that just ended. */
  changedPaths: string[]
  /** Whether the workspace is in imported-repo integration mode. */
  integrationMode: boolean
  /** Conversation id associated with the turn, if any. */
  conversationId?: string
}

/** Actions accepted by {@link autoCheckReducer}. */
export type AutoCheckAction =
  | { type: 'hydrate'; seconds: number }
  | { type: 'set'; seconds: number }
  | {
      type: 'arm'
      changedPaths: string[]
      integrationMode?: boolean
      conversationId?: string
    }
  | { type: 'tick' }
  | { type: 'pause' }
  | { type: 'resume' }
  | { type: 'start' }
  | { type: 'done' }
  | { type: 'cancel' }

/** Initial idle state (default 15s delay). */
export const AUTO_CHECK_IDLE: AutoCheckState = {
  delaySeconds: DEFAULT_AUTO_CHECK_SECONDS,
  status: 'idle',
  remaining: null,
  paused: false,
  changedPaths: [],
  integrationMode: false,
}

/**
 * Resolve persisted `project.settings.autoCheckSeconds` to whole seconds.
 * Explicit `0` means no delay (run immediately at the end of the turn).
 * Missing/invalid values fall back to {@link DEFAULT_AUTO_CHECK_SECONDS}.
 *
 * @param saved - Raw persisted setting value.
 * @returns Effective delay in whole seconds (`0` = immediate).
 */
export function resolveAutoCheckSeconds(saved: unknown): number {
  if (typeof saved === 'number' && Number.isFinite(saved)) {
    return Math.max(0, Math.floor(saved))
  }
  return DEFAULT_AUTO_CHECK_SECONDS
}

/**
 * Pure reducer for the post-response auto-check delay countdown.
 *
 * @param state - Current auto-check state.
 * @param action - Action to apply.
 * @returns Next auto-check state.
 */
export function autoCheckReducer(state: AutoCheckState, action: AutoCheckAction): AutoCheckState {
  switch (action.type) {
    case 'hydrate':
    case 'set': {
      const delaySeconds = resolveAutoCheckSeconds(action.seconds)
      if (delaySeconds <= 0) {
        return {
          ...AUTO_CHECK_IDLE,
          delaySeconds: 0,
        }
      }
      return {
        ...state,
        delaySeconds,
        ...(state.status === 'counting' && state.remaining !== null
          ? { remaining: Math.min(state.remaining, delaySeconds) }
          : {}),
      }
    }
    case 'arm': {
      if (state.delaySeconds <= 0) return state
      if (action.changedPaths.length === 0) return state
      return {
        delaySeconds: state.delaySeconds,
        status: 'counting',
        remaining: state.delaySeconds,
        paused: false,
        changedPaths: [...action.changedPaths],
        integrationMode: action.integrationMode === true,
        conversationId: action.conversationId,
      }
    }
    case 'tick': {
      if (state.status !== 'counting' || state.paused || state.remaining === null) return state
      if (state.remaining <= 1) {
        return {
          ...state,
          status: 'running',
          remaining: null,
          paused: false,
        }
      }
      return {
        ...state,
        remaining: state.remaining - 1,
      }
    }
    case 'pause': {
      if (state.status !== 'counting' || state.paused) return state
      return { ...state, paused: true }
    }
    case 'resume': {
      if (state.status !== 'counting' || !state.paused) return state
      return {
        ...state,
        paused: false,
        remaining: Math.max(1, state.remaining ?? state.delaySeconds),
      }
    }
    case 'start': {
      if (state.status !== 'counting') return state
      return {
        ...state,
        status: 'running',
        remaining: null,
        paused: false,
      }
    }
    case 'done':
    case 'cancel': {
      if (state.status === 'idle') return state
      return {
        ...AUTO_CHECK_IDLE,
        delaySeconds: state.delaySeconds,
      }
    }
  }
}

/**
 * Whether auto-check is currently counting down or actively running (auto-commit
 * should hold while true).
 *
 * @param state - Current auto-check state.
 * @returns `true` when `status` is `'counting'` or `'running'`.
 */
export function isAutoCheckActive(state: AutoCheckState): boolean {
  return state.status !== 'idle'
}

/**
 * Parses an `/autocheck [seconds]` command.
 *
 * Returns `{ seconds: null }` when `/autocheck` is typed with no argument (the
 * caller shows usage/current state), `{ seconds: n }` for a non-negative integer
 * argument (`0` runs immediately without a delay), or `null` when the input is
 * not the command.
 *
 * @param input - The raw chat input.
 * @returns The parsed command, or `null` when it is not `/autocheck`.
 */
export function parseAutoCheckCommand(input: string): { seconds: number | null } | null {
  const match = input.trim().match(/^\/autocheck(?:\s+(\d+))?$/i)
  if (!match) return null
  if (match[1] === undefined) return { seconds: null }
  return { seconds: Number(match[1]) }
}
