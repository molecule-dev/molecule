/**
 * Molecule middleware factory for Zod-based request validation.
 *
 * @module
 */

import { ZodError, type ZodType } from 'zod'

import { t } from '@molecule/api-i18n'
import type { MoleculeRequestHandler } from '@molecule/api-resource'

import type { ValidateOptions, ValidationError, ValidationSchema } from './types.js'

/**
 * Creates a resource middleware that validates the request body, params,
 * and/or query against the provided Zod schemas.
 *
 * On success the parsed (and possibly coerced/defaulted) values replace the
 * original request properties and `next()` is called.
 *
 * On failure a `400` JSON response is returned with structured error details,
 * or the status and body `options` name.
 *
 * @param schema - Object mapping request parts (`body`, `params`, `query`) to Zod schemas.
 * @param options - The failure response's status and body, when they are not the defaults.
 * @returns Framework-neutral middleware for a Molecule resource request.
 *
 * @example
 * ```typescript
 * import { validate } from '@molecule/api-middleware-validation'
 * import { z } from 'zod'
 *
 * router.post('/posts', validate({
 *   body: z.object({ title: z.string().min(1) }),
 *   query: z.object({ draft: z.coerce.boolean().default(false) }),
 * }), handler)
 * ```
 */
export function validate(
  schema: ValidationSchema,
  options: ValidateOptions = {},
): MoleculeRequestHandler {
  return (req, res, next): void => {
    const errors: ValidationError[] = []

    try {
      if (schema.body) {
        req.body = schema.body.parse(req.body)
      }
      if (schema.params) {
        req.params = schema.params.parse(req.params) as Record<string, string>
      }
      if (schema.query) {
        // Express 5 made `req.query` a getter-only property — direct
        // assignment throws `TypeError: Cannot set property query of
        // #<IncomingMessage> which has only a getter`. Use
        // `Object.defineProperty` to install a writable own-property that
        // shadows the prototype getter; downstream handlers reading
        // `req.query` then see the parsed/coerced value.
        Object.defineProperty(req, 'query', {
          value: schema.query.parse(req.query) as Record<string, string>,
          writable: true,
          enumerable: true,
          configurable: true,
        })
      }
    } catch (error) {
      if (error instanceof ZodError) {
        for (const issue of error.issues) {
          errors.push({
            field: issue.path.join('.'),
            message: issue.message,
            code: issue.code,
          })
        }
        res.status(options.status ?? 400).json(
          options.body
            ? options.body(errors)
            : {
                error: t('validation.failed', {}, { defaultValue: 'Validation failed' }),
                errors,
              },
        )
        return
      }
      throw error
    }

    next()
  }
}

/**
 * Convenience wrapper that validates only the request body.
 *
 * @param schema - Zod schema for `req.body`.
 * @param options - The failure response's status and body, when they are not the defaults.
 * @returns Framework-neutral middleware for a Molecule resource request.
 */
export function validateBody<T extends ZodType>(
  schema: T,
  options?: ValidateOptions,
): MoleculeRequestHandler {
  return validate({ body: schema }, options)
}

/**
 * Convenience wrapper that validates only URL params.
 *
 * @param schema - Zod schema for `req.params`.
 * @param options - The failure response's status and body, when they are not the defaults.
 * @returns Framework-neutral middleware for a Molecule resource request.
 */
export function validateParams<T extends ZodType>(
  schema: T,
  options?: ValidateOptions,
): MoleculeRequestHandler {
  return validate({ params: schema }, options)
}

/**
 * Convenience wrapper that validates only query string parameters.
 *
 * @param schema - Zod schema for `req.query`.
 * @param options - The failure response's status and body, when they are not the defaults.
 * @returns Framework-neutral middleware for a Molecule resource request.
 */
export function validateQuery<T extends ZodType>(
  schema: T,
  options?: ValidateOptions,
): MoleculeRequestHandler {
  return validate({ query: schema }, options)
}
