/**
 * Headless DOM touch gesture controller for pull-to-refresh.
 *
 * Ignores multi-touch gestures, scrolled containers, and elements that opt out
 * via CSS `overscroll-behavior-y: contain | none`, and serializes overlapping
 * async refreshes with a configurable post-refresh cooldown.
 *
 * @module
 */

import type {
  PullToRefreshController,
  PullToRefreshControllerOptions,
  PullToRefreshState,
} from './types.js'

const IDLE_STATE: PullToRefreshState = { phase: 'idle', distance: 0, progress: 0 }

/**
 * Checks whether a touch started inside an element that is itself scrolled
 * away from the top or explicitly contains vertical overscroll (e.g. a modal
 * or inner scroll pane).
 *
 * @param target - The `TouchEvent.target`.
 * @param boundary - Optional ancestor element where the walk stops.
 * @returns `true` if pull-to-refresh should ignore this gesture.
 */
export function startsInScrolledContainer(
  target: EventTarget | null,
  boundary?: HTMLElement | null,
): boolean {
  if (typeof Element === 'undefined' || !(target instanceof Element)) return false
  let node: Element | null = target
  while (node && node !== boundary && node !== document.body && node !== document.documentElement) {
    if (node.scrollTop > 0) return true
    if (typeof getComputedStyle === 'function') {
      const behavior = getComputedStyle(node).overscrollBehaviorY
      if (behavior === 'contain' || behavior === 'none') return true
    }
    node = node.parentElement
  }
  return false
}

const isAtScrollTop = (target: Window | HTMLElement): boolean => {
  if ('scrollY' in target) {
    return (target.scrollY ?? 0) <= 0 && (document.documentElement?.scrollTop ?? 0) <= 0
  }
  return 'scrollTop' in target ? target.scrollTop <= 0 : true
}

/**
 * Attaches passive touch listeners to drive a pull-to-refresh gesture.
 *
 * @param options - Refresh handler, thresholds, and state listener.
 * @returns Controller handle with `getState()` and `destroy()`.
 */
export function createPullToRefresh(
  options: PullToRefreshControllerOptions,
): PullToRefreshController {
  const threshold = Math.max(1, options.threshold ?? 80)
  const slack = Math.max(0, options.slack ?? 10)
  const cooldownMs = Math.max(0, options.cooldownMs ?? 1500)
  const triggerMode = options.triggerMode ?? 'release'
  const disabled = options.disabled ?? false
  const target: Window | HTMLElement | null =
    options.target !== undefined ? options.target : typeof window !== 'undefined' ? window : null

  let state: PullToRefreshState = IDLE_STATE
  let startY: number | null = null
  let armed = true
  let refreshing = false
  let destroyed = false
  let cooldownTimer: ReturnType<typeof setTimeout> | null = null

  const emit = (next: PullToRefreshState): void => {
    if (
      state.phase === next.phase &&
      state.distance === next.distance &&
      state.progress === next.progress
    ) {
      return
    }
    state = next
    options.onStateChange?.(next)
  }

  const triggerRefresh = (): void => {
    if (!armed || refreshing || destroyed) return
    armed = false
    refreshing = true
    emit({ phase: 'refreshing', distance: threshold, progress: 1 })
    void Promise.resolve()
      .then(() => options.onRefresh())
      .catch((_error: unknown) => {
        // Callers handle refresh errors inside onRefresh; always reset gesture state cleanly.
      })
      .finally(() => {
        refreshing = false
        if (destroyed) return
        emit(IDLE_STATE)
        if (cooldownMs === 0) {
          armed = true
        } else {
          cooldownTimer = setTimeout(() => {
            cooldownTimer = null
            armed = true
          }, cooldownMs)
        }
      })
  }

  if (disabled || !target) {
    return {
      getState: () => state,
      destroy: () => {
        destroyed = true
      },
    }
  }

  const boundary =
    typeof HTMLElement !== 'undefined' && target instanceof HTMLElement ? target : null

  const onStart = (event: Event): void => {
    if (destroyed || refreshing || !armed) {
      startY = null
      return
    }
    const touchEvent = event as TouchEvent
    const touch = touchEvent.touches?.[0]
    const singleTouch = touch && touchEvent.touches.length === 1
    startY =
      singleTouch &&
      isAtScrollTop(target) &&
      !startsInScrolledContainer(touchEvent.target, boundary)
        ? touch.clientY
        : null
  }

  const onMove = (event: Event): void => {
    if (destroyed || refreshing || startY === null) return
    const touchEvent = event as TouchEvent
    const touch = touchEvent.touches?.[0]
    if (!touch || touchEvent.touches.length !== 1) {
      startY = null
      emit(IDLE_STATE)
      return
    }
    const raw = touch.clientY - startY - slack
    if (raw <= 0) {
      emit(IDLE_STATE)
      return
    }
    const distance = Math.min(threshold, raw)
    const progress = Math.min(1, distance / threshold)
    const ready = distance >= threshold
    emit({ phase: ready ? 'ready' : 'pulling', distance, progress })
    if (ready && triggerMode === 'threshold') {
      startY = null
      triggerRefresh()
    }
  }

  const onEnd = (): void => {
    if (destroyed) return
    const shouldRefresh = startY !== null && state.phase === 'ready' && triggerMode === 'release'
    startY = null
    if (shouldRefresh) {
      triggerRefresh()
    } else if (!refreshing) {
      emit(IDLE_STATE)
    }
  }

  target.addEventListener('touchstart', onStart, { passive: true })
  target.addEventListener('touchmove', onMove, { passive: true })
  target.addEventListener('touchend', onEnd)
  target.addEventListener('touchcancel', onEnd)

  return {
    getState: () => state,
    destroy: () => {
      if (destroyed) return
      destroyed = true
      if (cooldownTimer !== null) {
        clearTimeout(cooldownTimer)
        cooldownTimer = null
      }
      target.removeEventListener('touchstart', onStart)
      target.removeEventListener('touchmove', onMove)
      target.removeEventListener('touchend', onEnd)
      target.removeEventListener('touchcancel', onEnd)
    },
  }
}
