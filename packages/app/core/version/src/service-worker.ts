import { error } from '@molecule/app-logger'

import type { ServiceWorkerController, VersionEvent, VersionState } from './types.js'

/**
 * Creates a service worker controller.
 *
 * @param updateState - Function to update the version state.
 * @param emit - Function to emit events.
 * @returns The service worker controller.
 */
export const createServiceWorkerController = (
  updateState: (partial: Partial<VersionState>) => void,
  emit: <T>(event: VersionEvent, data: T) => void,
): {
  controller: ServiceWorkerController
  getRegistration: () => ServiceWorkerRegistration | null
} => {
  let registration: ServiceWorkerRegistration | null = null
  let updateFoundListener: (() => void) | null = null
  let controllerChangeListener: (() => void) | null = null
  let installingWorker: ServiceWorker | null = null
  let stateChangeListener: (() => void) | null = null

  const detachListeners = (): void => {
    if (installingWorker && stateChangeListener) {
      installingWorker.removeEventListener?.('statechange', stateChangeListener)
    }
    installingWorker = null
    stateChangeListener = null

    if (registration && updateFoundListener) {
      registration.removeEventListener?.('updatefound', updateFoundListener)
    }
    updateFoundListener = null

    if (
      controllerChangeListener &&
      typeof navigator !== 'undefined' &&
      'serviceWorker' in navigator
    ) {
      navigator.serviceWorker.removeEventListener?.('controllerchange', controllerChangeListener)
    }
    controllerChangeListener = null
  }

  const controller: ServiceWorkerController = {
    async register(scriptUrl = '/service-worker.js') {
      if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
        return null
      }

      try {
        detachListeners()
        registration = await navigator.serviceWorker.register(scriptUrl)

        updateFoundListener = () => {
          if (installingWorker && stateChangeListener) {
            installingWorker.removeEventListener?.('statechange', stateChangeListener)
          }
          const newWorker = registration?.installing ?? null
          installingWorker = newWorker
          if (!newWorker) {
            stateChangeListener = null
            return
          }
          stateChangeListener = () => {
            if (newWorker.state === 'installed' && navigator.serviceWorker.controller) {
              updateState({ isServiceWorkerWaiting: true })
              emit('service-worker-waiting', { registration })
            }
          }
          newWorker.addEventListener('statechange', stateChangeListener)
        }
        registration.addEventListener('updatefound', updateFoundListener)

        // Handle controller change (new SW activated)
        controllerChangeListener = () => {
          emit('service-worker-activated', {})
        }
        navigator.serviceWorker.addEventListener('controllerchange', controllerChangeListener)

        return registration
      } catch (err) {
        error('Service worker registration failed:', err)
        return null
      }
    },

    async unregister() {
      if (!registration) return false

      try {
        detachListeners()
        await registration.unregister()
        registration = null
        return true
      } catch (_error) {
        // Unregistration failure is non-critical; returning false signals the caller.
        return false
      }
    },

    async update() {
      if (registration) {
        await registration.update()
      }
    },

    skipWaiting() {
      const waiting = registration?.waiting
      if (waiting) {
        waiting.postMessage({ type: 'SKIP_WAITING' })
      }
    },

    getRegistration() {
      return registration
    },

    getWaiting() {
      return registration?.waiting || null
    },

    isWaiting() {
      return !!registration?.waiting
    },

    postMessage(message: unknown) {
      if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
        navigator.serviceWorker.controller?.postMessage(message)
      }
    },
  }

  return {
    controller,
    getRegistration: () => registration,
  }
}
