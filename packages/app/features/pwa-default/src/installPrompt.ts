/**
 * Framework-agnostic PWA install-prompt controller (`beforeinstallprompt` / `appinstalled`).
 *
 * Captures the browser's deferred `beforeinstallprompt` event, tracks installed and prompting
 * state, and exposes an immutable snapshot + subscription API that works in React
 * (`useSyncExternalStore`), Vue, Svelte, Solid, Angular, and vanilla JS without importing
 * `virtual:pwa-register`.
 *
 * @module
 */

/**
 * Browser `beforeinstallprompt` event fired when a PWA meets installability criteria.
 */
export interface BeforeInstallPromptEvent extends Event {
  /** Target platforms advertised by the browser (e.g. `['web']`). */
  readonly platforms: readonly string[]
  /** Resolves with the user's choice once the native install dialog closes. */
  readonly userChoice: Promise<{
    outcome: 'accepted' | 'dismissed'
    platform: string
  }>
  /** Displays the native install prompt dialog. */
  prompt(): Promise<void>
}

/**
 * Result returned by {@link InstallPromptController.prompt} and {@link promptInstall}.
 */
export type InstallPromptOutcome = 'accepted' | 'dismissed' | 'unavailable'

/**
 * Immutable snapshot of the PWA install-prompt lifecycle.
 */
export interface InstallPromptState {
  /** Whether a deferred install prompt is currently available to show. */
  canInstall: boolean
  /** Whether the app is already installed (running standalone or installed this session). */
  installed: boolean
  /** Whether the native install prompt is currently open and awaiting user choice. */
  prompting: boolean
  /** The most recent prompt outcome, or `null` if no prompt has completed yet. */
  outcome: 'accepted' | 'dismissed' | null
}

/**
 * Options for {@link createInstallPrompt}.
 */
export interface InstallPromptOptions {
  /**
   * Window to attach `beforeinstallprompt` and `appinstalled` listeners to.
   * Defaults to global `window` when running in a browser.
   */
  target?: Window
}

/**
 * Framework-agnostic controller for the browser PWA install prompt.
 */
export interface InstallPromptController {
  /** Returns the current immutable install-prompt state snapshot. */
  getState(): InstallPromptState
  /**
   * Shows the deferred browser install prompt if one is available.
   *
   * @returns `'accepted'`, `'dismissed'`, or `'unavailable'` when no prompt can be shown.
   */
  prompt(): Promise<InstallPromptOutcome>
  /**
   * Subscribes to install-prompt state changes.
   *
   * @param listener - Invoked with the updated state snapshot whenever state changes.
   * @returns Unsubscribe function.
   */
  subscribe(listener: (state: InstallPromptState) => void): () => void
  /** Removes window event listeners and clears all subscribers. */
  destroy(): void
}

const IDLE_STATE: InstallPromptState = Object.freeze({
  canInstall: false,
  installed: false,
  prompting: false,
  outcome: null,
})

const IDLE_CONTROLLER: InstallPromptController = {
  getState: () => IDLE_STATE,
  prompt: async () => 'unavailable',
  subscribe: () => () => {},
  destroy: () => {},
}

/**
 * Narrows a DOM `Event` to {@link BeforeInstallPromptEvent}.
 *
 * @param event - Candidate event dispatched on `window`.
 * @returns `true` when the event exposes `prompt()` and `userChoice`.
 */
function isBeforeInstallPromptEvent(event: Event): event is BeforeInstallPromptEvent {
  return (
    typeof (event as Partial<BeforeInstallPromptEvent>).prompt === 'function' &&
    'userChoice' in event
  )
}

/**
 * Detects whether the app is already running in standalone installed mode.
 *
 * @param target - Window to inspect for display-mode media query and iOS `navigator.standalone`.
 * @returns `true` when running as an installed standalone PWA.
 */
function isStandaloneMode(target: Window): boolean {
  try {
    if (target.matchMedia?.('(display-mode: standalone)')?.matches === true) {
      return true
    }
  } catch (_error) {
    // Restricted or synthetic window implementations may throw from matchMedia.
  }

  try {
    const nav = target.navigator ?? (typeof navigator !== 'undefined' ? navigator : undefined)
    return (nav as { standalone?: boolean } | undefined)?.standalone === true
  } catch (_error) {
    // Blocked or opaque contexts may throw when reading navigator.
    return false
  }
}

/**
 * Creates a framework-agnostic PWA install-prompt controller bound to a `Window` target.
 *
 * Safe to call during SSR (`typeof window === 'undefined'`): returns an idle controller
 * whose state is `{ canInstall: false, installed: false, prompting: false, outcome: null }`
 * and whose `prompt()` resolves to `'unavailable'`.
 *
 * @param options - Optional window target override (defaults to global `window`).
 * @returns An {@link InstallPromptController} listening for `beforeinstallprompt` and `appinstalled`.
 */
export function createInstallPrompt(options?: InstallPromptOptions): InstallPromptController {
  const target = options?.target ?? (typeof window !== 'undefined' ? window : undefined)
  if (!target) {
    return {
      getState: () => IDLE_STATE,
      prompt: async () => 'unavailable',
      subscribe: () => () => {},
      destroy: () => {},
    }
  }

  const listeners = new Set<(state: InstallPromptState) => void>()
  let deferredPrompt: BeforeInstallPromptEvent | null = null
  let destroyed = false
  let state: InstallPromptState = Object.freeze({
    canInstall: false,
    installed: isStandaloneMode(target),
    prompting: false,
    outcome: null,
  })

  const updateState = (updates: Partial<InstallPromptState>): void => {
    const next: InstallPromptState = Object.freeze({ ...state, ...updates })
    if (
      next.canInstall === state.canInstall &&
      next.installed === state.installed &&
      next.prompting === state.prompting &&
      next.outcome === state.outcome
    ) {
      return
    }
    state = next
    for (const listener of [...listeners]) {
      listener(state)
    }
  }

  const handleBeforeInstallPrompt = (event: Event): void => {
    if (!isBeforeInstallPromptEvent(event)) return
    event.preventDefault()
    if (state.installed) return
    deferredPrompt = event
    updateState({ canInstall: true })
  }

  const handleAppInstalled = (): void => {
    deferredPrompt = null
    updateState({
      canInstall: false,
      installed: true,
      prompting: false,
    })
  }

  target.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt)
  target.addEventListener('appinstalled', handleAppInstalled)

  return {
    getState(): InstallPromptState {
      return state
    },

    async prompt(): Promise<InstallPromptOutcome> {
      if (destroyed || !deferredPrompt || state.prompting || state.installed) {
        return 'unavailable'
      }

      const event = deferredPrompt
      deferredPrompt = null
      updateState({ prompting: true })

      try {
        await event.prompt()
        const choice = await event.userChoice
        const outcome: 'accepted' | 'dismissed' =
          choice?.outcome === 'accepted' ? 'accepted' : 'dismissed'
        updateState({
          canInstall: false,
          installed: state.installed || outcome === 'accepted',
          prompting: false,
          outcome,
        })
        return outcome
      } catch (_error) {
        updateState({
          canInstall: false,
          prompting: false,
        })
        return 'unavailable'
      }
    },

    subscribe(listener: (nextState: InstallPromptState) => void): () => void {
      if (destroyed) {
        return () => {}
      }
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },

    destroy(): void {
      if (destroyed) return
      destroyed = true
      deferredPrompt = null
      target.removeEventListener('beforeinstallprompt', handleBeforeInstallPrompt)
      target.removeEventListener('appinstalled', handleAppInstalled)
      listeners.clear()
    },
  }
}

let sharedController: InstallPromptController | null = null
let sharedWindow: Window | undefined

/**
 * Returns the lazily created shared install-prompt controller for the current `window`.
 * Returns an idle SSR-safe controller when `window` is undefined.
 *
 * @returns Shared {@link InstallPromptController} instance.
 */
export function getInstallPrompt(): InstallPromptController {
  if (typeof window === 'undefined') {
    return IDLE_CONTROLLER
  }
  if (!sharedController || sharedWindow !== window) {
    sharedController?.destroy()
    sharedWindow = window
    sharedController = createInstallPrompt({ target: window })
  }
  return sharedController
}

/**
 * Returns the current state snapshot from the shared install-prompt controller.
 * Stable across unchanged renders, so it can be passed directly to React's
 * `useSyncExternalStore`.
 *
 * @returns Current {@link InstallPromptState}.
 */
export function getInstallPromptState(): InstallPromptState {
  return getInstallPrompt().getState()
}

/**
 * Triggers the deferred browser install prompt on the shared controller.
 *
 * @returns `'accepted'`, `'dismissed'`, or `'unavailable'`.
 */
export function promptInstall(): Promise<InstallPromptOutcome> {
  return getInstallPrompt().prompt()
}

/**
 * Subscribes to state changes on the shared install-prompt controller.
 *
 * @param listener - Invoked with the new state snapshot whenever state changes.
 * @returns Unsubscribe function.
 */
export function subscribeInstallPrompt(listener: (state: InstallPromptState) => void): () => void {
  return getInstallPrompt().subscribe(listener)
}

/**
 * Destroys and clears the shared singleton install-prompt controller.
 * Intended for test isolation between cases.
 */
export function resetInstallPromptForTests(): void {
  sharedController?.destroy()
  sharedController = null
  sharedWindow = undefined
}
