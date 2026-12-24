/**
 * Pure helpers backing the `/autocommit <seconds>` command and its countdown
 * badge.
 *
 * `/autocommit <n>` arms a client-side, debounce-style countdown: every file
 * change restarts an `n`-second timer, and when the timer reaches zero the chat
 * fires the *existing* `/commit` path (no new backend). After a commit the timer
 * disarms (pauses) until the next file change, so a clean tree is never
 * committed in a loop. `/autocommit 0` cancels it entirely.
 *
 * Auto-commit is ON BY DEFAULT: a project that has never persisted
 * `autoCommitSeconds` resolves to {@link DEFAULT_AUTO_COMMIT_SECONDS} (see
 * {@link resolveAutoCommitSeconds}); only an explicit `0` keeps it off.
 *
 * The cadence is a PERSISTED project setting (`project.settings.autoCommitSeconds`),
 * not a per-session toggle: the component debounce-PATCHes it whenever the user
 * changes it and, on load, dispatches `hydrate` to restore it in the paused
 * state — so it survives a reload/reconnect (it re-arms on the next file change).
 *
 * The countdown is modelled as a pure reducer here so the
 * arm/hydrate/reset/tick/fire state machine can be unit tested without React,
 * timers, or a backend. The component owns only the side effects: the GET that
 * hydrates the persisted cadence, the debounced PATCH that persists changes, a
 * 1s interval dispatching `tick`, a file-change effect dispatching `reset`, and
 * a `fire`-when-due effect that runs `/commit` then dispatches `fired`. The
 * component also owns the HOLD: while the agent is still working (a turn is
 * streaming locally or remotely, or an auto-fix follow-up is pending) it
 * suspends the tick interval and the fire effect, so a commit only ever happens
 * once the agent and the user are actually finished — never mid-turn. Any
 * user-facing prose lives in the component via `t()`, never here.
 *
 * @module
 */

/**
 * The countdown's state.
 *
 * `intervalSeconds` is the configured cadence (`0` = disabled). `remaining` is
 * the live count: a positive number while counting down, `0` at the instant a
 * commit is due, and `null` while disabled or paused (after a commit, awaiting
 * the next file change to re-arm).
 */
export interface AutoCommitState {
  /** Configured countdown length in seconds; `0` when auto-commit is off. */
  intervalSeconds: number
  /** Seconds left until the next auto-commit; `null` when disabled or paused. */
  remaining: number | null
}

/**
 * Actions the countdown reducer accepts.
 *
 * - `set` — apply a `/autocommit <seconds>` command (`seconds <= 0` disables);
 *   arms AND starts a fresh countdown (an explicit, just-now user choice).
 * - `hydrate` — restore a cadence persisted on the project (e.g. on reload),
 *   enabled but PAUSED (`seconds <= 0` disables). Unlike `set`, it does NOT
 *   start counting down — the countdown only re-arms on the next file change —
 *   so reopening a project never auto-commits a tree the user hasn't touched.
 * - `reset` — a file changed; restart the full countdown (no-op when disabled).
 * - `tick` — one second elapsed; decrement toward zero (no-op when paused).
 * - `fired` — a commit was just dispatched; pause until the next file change.
 */
export type AutoCommitAction =
  | { type: 'set'; seconds: number }
  | { type: 'hydrate'; seconds: number }
  | { type: 'reset' }
  | { type: 'tick' }
  | { type: 'fired' }
  | { type: 'cancel' }

/** The disabled (off) countdown state — the reducer's initial value. */
export const AUTO_COMMIT_DISABLED: AutoCommitState = { intervalSeconds: 0, remaining: null }

/**
 * The default auto-commit cadence in seconds — auto-commit is ON by default.
 * Projects that have never persisted `autoCommitSeconds` hydrate to this
 * cadence (paused, arming on the first file change); only an explicit `0`
 * (the user cancelled) keeps auto-commit off.
 *
 * The value is the TOTAL debounce after the last file change (once the agent's
 * turn has finished): a short quiet period, then the final
 * {@link AUTO_COMMIT_COUNTDOWN_VISIBLE_SECONDS} seconds render as a live
 * countdown on the commit button. 5s = 2s quiet + 3s visible countdown.
 */
export const DEFAULT_AUTO_COMMIT_SECONDS = 5

/**
 * How many final seconds of the countdown are DISPLAYED as a live countdown.
 * Until the countdown drops to this threshold, the commit-bar button stays a
 * plain green "Commit" (a bare "12s" pill told users nothing); the countdown
 * label only takes over for these last seconds, right before the auto-commit
 * fires. Cadences at or below the threshold show the countdown the whole time.
 */
export const AUTO_COMMIT_COUNTDOWN_VISIBLE_SECONDS = 3

/**
 * Whether the countdown is in its visible window — armed and within the final
 * {@link AUTO_COMMIT_COUNTDOWN_VISIBLE_SECONDS} seconds — i.e. the commit
 * button should render the live "Auto-commit in Ns" label instead of "Commit".
 *
 * @param state - The countdown state.
 * @returns `true` when armed with at most the visible-window seconds left.
 */
export function isAutoCommitCountdownVisible(state: AutoCommitState): boolean {
  return state.remaining !== null && state.remaining <= AUTO_COMMIT_COUNTDOWN_VISIBLE_SECONDS
}

/**
 * Resolves the persisted `project.settings.autoCommitSeconds` value to the
 * effective cadence. A finite number is an explicit user choice: positive
 * values floor to whole seconds, non-positive values mean "the user turned
 * auto-commit off" (`0`). Anything else — missing, never configured, or
 * invalid — falls back to {@link DEFAULT_AUTO_COMMIT_SECONDS}, because
 * auto-commit is on by default.
 *
 * @param saved - The raw persisted setting value.
 * @returns The effective cadence in whole seconds (`0` = off).
 */
export function resolveAutoCommitSeconds(saved: unknown): number {
  if (typeof saved === 'number' && Number.isFinite(saved)) {
    return Math.max(0, Math.floor(saved))
  }
  return DEFAULT_AUTO_COMMIT_SECONDS
}

/**
 * Pure reducer for the auto-commit countdown. Deterministic and side-effect
 * free: the component performs the actual commit when {@link isAutoCommitDue}
 * becomes true, then dispatches `fired`.
 *
 * @param state - The current countdown state.
 * @param action - The action to apply.
 * @returns The next countdown state.
 */
export function autoCommitReducer(
  state: AutoCommitState,
  action: AutoCommitAction,
): AutoCommitState {
  switch (action.type) {
    case 'set':
      // <= 0 cancels; a positive cadence arms and starts the first countdown.
      if (action.seconds <= 0) return AUTO_COMMIT_DISABLED
      return { intervalSeconds: action.seconds, remaining: action.seconds }
    case 'hydrate':
      // Restore a persisted cadence in the paused state: enabled (so the badge
      // shows "on") but NOT counting down — it re-arms via `reset` on the next
      // file change. <= 0 means auto-commit was off on the project.
      if (action.seconds <= 0) return AUTO_COMMIT_DISABLED
      return { intervalSeconds: action.seconds, remaining: null }
    case 'reset':
      // A file changed: re-arm the full countdown — but only when enabled.
      if (state.intervalSeconds <= 0) return state
      return { intervalSeconds: state.intervalSeconds, remaining: state.intervalSeconds }
    case 'tick':
      // Disabled or paused (remaining === null) ignores ticks, and a countdown at 0 stays the same state:
      // a viewer who cannot commit keeps ticking there, and a new object each second would re-render the panel.
      if (state.remaining === null || state.remaining === 0) return state
      return { intervalSeconds: state.intervalSeconds, remaining: Math.max(0, state.remaining - 1) }
    case 'fired':
    case 'cancel':
      // Commit dispatched or cancelled: pause (don't fire) until the next
      // file change re-arms via `reset`. Keep the configured cadence.
      if (state.intervalSeconds <= 0) return state
      return { intervalSeconds: state.intervalSeconds, remaining: null }
  }
}

/**
 * Whether auto-commit is enabled (a positive cadence is configured), regardless
 * of whether it is currently counting down or paused.
 *
 * @param state - The countdown state.
 * @returns `true` when `intervalSeconds > 0`.
 */
export function isAutoCommitEnabled(state: AutoCommitState): boolean {
  return state.intervalSeconds > 0
}

/**
 * Whether the countdown is actively armed (counting down), i.e. a 1s tick
 * interval should be running. False when disabled or paused after a commit.
 *
 * @param state - The countdown state.
 * @returns `true` when `remaining` is a number.
 */
export function isAutoCommitArmed(state: AutoCommitState): boolean {
  return state.remaining !== null
}

/**
 * Whether a commit is due this instant (the countdown has reached zero). The
 * component reacts to this by running `/commit` and dispatching `fired`.
 *
 * @param state - The countdown state.
 * @returns `true` when `remaining === 0`.
 */
export function isAutoCommitDue(state: AutoCommitState): boolean {
  return state.remaining === 0
}

/**
 * Parses an `/autocommit [seconds]` command.
 *
 * Returns `{ seconds: null }` when `/autocommit` is typed with no argument (the
 * caller shows usage/current state), `{ seconds: n }` for a non-negative integer
 * argument (`0` cancels), or `null` when the input is not the command.
 *
 * @param input - The raw chat input.
 * @returns The parsed command, or `null` when it is not `/autocommit`.
 */
export function parseAutoCommitCommand(input: string): { seconds: number | null } | null {
  const match = input.trim().match(/^\/autocommit(?:\s+(\d+))?$/i)
  if (!match) return null
  if (match[1] === undefined) return { seconds: null }
  return { seconds: Number(match[1]) }
}

/**
 * Formats the countdown's remaining seconds for the compact badge (e.g. `"12s"`).
 * Returns `''` when there is nothing to show (disabled or paused).
 *
 * @param state - The countdown state.
 * @returns The badge label, or `''`.
 */
export function formatAutoCommitBadge(state: AutoCommitState): string {
  if (state.remaining === null) return ''
  return `${state.remaining}s`
}
