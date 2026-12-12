import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException } from '@nestjs/common'
import type express from 'express'

import { classifyTaggedError, sendSanitizedError } from './error.js'
import { exchangeFor } from './router.js'
import type { CreateServerOptions } from './types.js'

/**
 * Global NestJS `ExceptionFilter` enforcing Molecule's sanitized error contract across
 * native NestJS controllers, guards, pipes, and interceptors.
 *
 * - Client-facing NestJS `HttpException`s (400-499) emit safe JSON without stack traces.
 * - Deliberately tagged Molecule errors (`{ statusCode, errorKey }`) emit `{ error, errorKey }`.
 * - Untagged 5xx / internal exceptions strip credentials/cookies, report to `@molecule/api-error-tracking`,
 *   and return an opaque `500 {"error":"Internal Server Error"}`.
 */
export class MoleculeExceptionFilter implements ExceptionFilter {
  /**
   * Creates a global NestJS exception filter.
   * @param clientAddress - Optional client IP resolver shared with the server.
   */
  constructor(private readonly clientAddress?: CreateServerOptions['clientAddress']) {}

  /**
   * Handles an uncaught exception thrown during a NestJS HTTP request.
   * @param exception - Thrown value from a controller, guard, pipe, or interceptor.
   * @param host - NestJS execution arguments host.
   */
  catch(exception: unknown, host: ArgumentsHost): void {
    if (host.getType() !== 'http') return
    const httpContext = host.switchToHttp()
    const req = httpContext.getRequest<express.Request>()
    const res = httpContext.getResponse<express.Response>()
    const exchange = exchangeFor(req, res, this.clientAddress)

    if (exception instanceof HttpException) {
      const status = exception.getStatus()
      const payload = exception.getResponse()
      const tagged = classifyTaggedError(payload)
      if (tagged) {
        sendSanitizedError(tagged, exchange.request, exchange.response)
        exchange.response.flushToExpress(res, req.method === 'HEAD')
        return
      }
      if (status >= 400 && status < 500) {
        exchange.response.removeHeader('authorization')
        exchange.response.removeHeader('set-cookie')
        exchange.response.clearCookies()
        const body =
          typeof payload === 'string'
            ? { error: payload }
            : typeof payload === 'object' && payload !== null
              ? payload
              : { error: exception.message }
        exchange.response.status(status).json(body)
        exchange.response.flushToExpress(res, req.method === 'HEAD')
        return
      }
    }

    sendSanitizedError(exception, exchange.request, exchange.response)
    exchange.response.flushToExpress(res, req.method === 'HEAD')
  }
}

Catch()(MoleculeExceptionFilter)
