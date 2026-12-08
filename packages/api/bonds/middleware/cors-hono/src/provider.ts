import createCors from 'cors'

import type { CorsOptions, Middleware } from '@molecule/api-middleware-cors'
import { createDefaultCorsOptions } from '@molecule/api-middleware-cors'

interface CorsResponse {
  status(code: number): CorsResponse
  setHeader(name: string, value: string): void
  getHeader(name: string): string | undefined
  end(): void
}

/**
 * Applies the same CORS policy and preflight response as the Express bond.
 * @param options - Allowed origins, methods, headers, and credential policy.
 * @returns Middleware compatible with the Hono resource adapter.
 */
export function corsFactory(options: CorsOptions): Middleware {
  if (
    options.credentials &&
    (options.origin === '*' || options.origin === undefined || options.origin === true)
  ) {
    throw new Error('Credentialed CORS requires an explicit origin allowlist.')
  }
  const handler = createCors(options as createCors.CorsOptions)
  return (req, res, next) =>
    new Promise<void>((resolve, reject) => {
      const response = res as CorsResponse
      const bridge = {
        statusCode: 200,
        setHeader: (name: string, value: string) => response.setHeader(name, value),
        getHeader: (name: string) => response.getHeader(name),
        end() {
          response.status(this.statusCode).end()
          resolve()
        },
      }
      handler(req as createCors.CorsRequest, bridge, (error) => {
        if (error) return reject(error)
        next()
        resolve()
      })
    })
}

/** Default strict CORS policy, ready to use with a same-origin API. */
export const provider: Middleware = corsFactory(createDefaultCorsOptions({}))
