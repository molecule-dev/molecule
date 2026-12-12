import {
  createRequestHandler,
  type MoleculeRequestHandler,
  type MoleculeRouter,
} from '@molecule/api-resource'
import { createRequestHandlerMap as createDeviceMap } from '@molecule/api-resource-device'
import { mountDefaultDeviceRoutes } from '@molecule/api-resource-device/mount.js'
import {
  authorization,
  createRequestHandlerMap as createUserMap,
} from '@molecule/api-resource-user'
import {
  mountDefaultUserAuthRoutes,
  mountDefaultUserBillingRoutes,
  mountDefaultUserCrudRoutes,
  mountDefaultUserOAuthLoginRoute,
  mountDefaultUserResetPasswordRoute,
  mountDefaultUserSecurityRoutes,
  mountDefaultUserVerifyPaymentRoutes,
} from '@molecule/api-resource-user/mount.js'

/** Router with middleware registration and Molecule resource handler support. */
export interface DefaultResourceRouter extends MoleculeRouter {
  use(...handlers: MoleculeRequestHandler[]): unknown
}

/**
 * Mounts the canonical user and device routes and resolves sessions for the Fastify API.
 * @param router - The API router.
 * @param options - Optional policy for accepting and refreshing session credentials.
 */
export function mountDefaultRoutes(
  router: DefaultResourceRouter,
  options?: Parameters<typeof authorization.verifyMiddleware>[0],
): void {
  const user = createUserMap(createRequestHandler)
  const device = createDeviceMap(createRequestHandler)
  router.use(authorization.verifyMiddleware(options))
  mountDefaultDeviceRoutes(router, device)
  mountDefaultUserAuthRoutes(router, user)
  mountDefaultUserOAuthLoginRoute(router, user)
  mountDefaultUserResetPasswordRoute(router, user)
  mountDefaultUserCrudRoutes(router, user)
  mountDefaultUserSecurityRoutes(router, user)
  mountDefaultUserBillingRoutes(router, user)
  mountDefaultUserVerifyPaymentRoutes(router, user)
}
