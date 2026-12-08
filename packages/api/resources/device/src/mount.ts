import type { MoleculeRouter } from '@molecule/api-resource'

import type { DeviceRequestHandlerMap as DeviceMap } from './requestHandlerMap.js'

/**
 * Mounts the standard device routes:
 *
 * - `GET /devices/push/public-key` (public — the VAPID public key browsers
 *   need for `pushManager.subscribe({ applicationServerKey })`; bond-gated
 *   404/503 when no push provider is bonded/configured)
 * - `GET /devices` (auth+query)
 * - `GET /devices/:id` (authUser+read)
 * - `PATCH /devices/:id` (authUser+update)
 * - `DELETE /devices/:id` (authUser+del)
 */
export function mountDefaultDeviceRoutes(router: MoleculeRouter, device: DeviceMap): void {
  // Mounted before /devices/:id so the literal "push" segment can never be
  // captured as an :id. Guarded like user.readSelf/oauthAuthorize so older
  // handler maps (and test fixtures) without the handler still mount.
  if (device.pushPublicKey) {
    router.get('/devices/push/public-key', device.pushPublicKey)
  }
  router.get('/devices', device.auth, device.query)
  router.get('/devices/:id', device.authUser, device.read)
  router.patch('/devices/:id', device.authUser, device.update)
  router.delete('/devices/:id', device.authUser, device.del)
}
