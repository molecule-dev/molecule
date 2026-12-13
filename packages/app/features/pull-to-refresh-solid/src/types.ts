/**
 * Shared types for `@molecule/app-pull-to-refresh-solid`.
 *
 * @module
 */

import type { JSX } from 'solid-js'

/** Current gesture phase of a pull-to-refresh controller. */
export type PullToRefreshPhase = 'idle' | 'pulling' | 'ready' | 'refreshing'

/** When a refresh triggers: on touch release after threshold, or immediately on reaching threshold. */
export type PullToRefreshTriggerMode = 'release' | 'threshold'

/** Live pull state reported by the controller. */
export interface PullToRefreshState {
  /** Current gesture lifecycle phase. */
  phase: PullToRefreshPhase
  /** Effective pull distance in pixels (`0` to `threshold`). */
  distance: number
  /** Normalized progress from `0` to `1`. */
  progress: number
}

/** Configuration for {@link createPullToRefresh}. */
export interface PullToRefreshControllerOptions {
  /** Callback invoked when a pull triggers a refresh. */
  onRefresh: () => void | Promise<void>
  /** Scroll target to observe (`window` by default). */
  target?: Window | HTMLElement | null
  /** Pull distance in pixels (after `slack`) required to trigger refresh. Defaults to `80`. */
  threshold?: number
  /** Initial touch movement deadzone in pixels ignored before pulling starts. Defaults to `10`. */
  slack?: number
  /** Minimum cooldown in milliseconds after a refresh completes before re-arming. Defaults to `1500`. */
  cooldownMs?: number
  /** Disables gesture handling while `true`. Defaults to `false`. */
  disabled?: boolean
  /** Whether refresh fires on release (`'release'`, default) or immediately at threshold (`'threshold'`). */
  triggerMode?: PullToRefreshTriggerMode
  /** Listener called whenever pull state changes. */
  onStateChange?: (state: PullToRefreshState) => void
}

/** Handle returned by {@link createPullToRefresh}. */
export interface PullToRefreshController {
  /** Returns the current pull state snapshot. */
  getState: () => PullToRefreshState
  /** Detaches all DOM listeners and clears timers. */
  destroy: () => void
}

/** Props for {@link PullToRefresh}. */
export interface PullToRefreshProps {
  /** Callback invoked when a pull triggers a refresh. */
  onRefresh: () => void | Promise<void>
  /** Pull distance in pixels (after `slack`) required to trigger refresh. Defaults to `80`. */
  threshold?: number
  /** Initial drag deadzone in pixels ignored before pulling starts. Defaults to `10`. */
  slack?: number
  /** Post-refresh cooldown in milliseconds before another pull triggers. Defaults to `1500`. */
  cooldownMs?: number
  /** Disables pull-to-refresh gesture handling while `true`. Defaults to `false`. */
  disabled?: boolean
  /** Trigger refresh on touch release (`'release'`, default) or immediately at threshold (`'threshold'`). */
  triggerMode?: PullToRefreshTriggerMode
  /** Custom label while pulling below threshold. */
  pullLabel?: string
  /** Custom label once threshold is reached. */
  releaseLabel?: string
  /** Custom label while refresh is running. */
  refreshingLabel?: string
  /** Optional custom indicator renderer receiving live gesture state. */
  renderIndicator?: (state: PullToRefreshState) => JSX.Element
  /** Extra classes applied to the indicator container. */
  className?: string
  /** Optional content rendered alongside the pull-to-refresh indicator. */
  children?: JSX.Element
}
