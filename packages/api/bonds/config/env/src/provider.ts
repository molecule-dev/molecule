/**
 * Environment-based configuration provider.
 *
 * @module
 */

import type { ConfigProvider, ConfigSchema, ConfigValidationResult } from '@molecule/api-config'
import { t } from '@molecule/api-i18n'

/**
 * Creates an environment configuration provider backed by explicit runtime bindings.
 * @param environment - The variables to expose to Molecule packages.
 * @returns A configuration provider scoped to the supplied variables.
 */
export function createProvider(environment: Record<string, string | undefined>): ConfigProvider {
  return {
    get<T = string>(key: string, defaultValue?: T): T | undefined {
      const value = environment[key]
      if (value === undefined) {
        return defaultValue
      }
      return value as T
    },

    getRequired<T = string>(key: string): T {
      const value = environment[key]
      if (value === undefined) {
        throw new Error(
          t(
            'config.error.required',
            { key },
            { defaultValue: "Required configuration '{{key}}' is not set." },
          ),
        )
      }
      return value as T
    },

    getAll(): Record<string, unknown> {
      return { ...environment }
    },

    has(key: string): boolean {
      return environment[key] !== undefined
    },

    set(key: string, value: unknown): void {
      environment[key] = String(value)
    },

    validate(schema: ConfigSchema[]): ConfigValidationResult {
      const errors: ConfigValidationResult['errors'] = []
      const warnings: ConfigValidationResult['warnings'] = []

      for (const config of schema) {
        const value = environment[config.key]

        if (config.required && value === undefined) {
          errors.push({
            key: config.key,
            message: t(
              'config.error.required',
              { key: config.key },
              { defaultValue: "Required configuration '{{key}}' is not set." },
            ),
          })
          continue
        }

        if (value === undefined) {
          continue
        }

        if (config.type === 'number') {
          const num = Number(value)
          if (isNaN(num)) {
            errors.push({
              key: config.key,
              message: t(
                'config.error.mustBeNumber',
                { key: config.key },
                { defaultValue: "Configuration '{{key}}' must be a number." },
              ),
            })
          } else {
            if (config.min !== undefined && num < config.min) {
              errors.push({
                key: config.key,
                message: t(
                  'config.error.minValue',
                  { key: config.key, min: String(config.min) },
                  { defaultValue: "Configuration '{{key}}' must be at least {{min}}." },
                ),
              })
            }
            if (config.max !== undefined && num > config.max) {
              errors.push({
                key: config.key,
                message: t(
                  'config.error.maxValue',
                  { key: config.key, max: String(config.max) },
                  { defaultValue: "Configuration '{{key}}' must be at most {{max}}." },
                ),
              })
            }
          }
        }

        if (config.type === 'boolean') {
          if (!['true', 'false', '1', '0'].includes(value.toLowerCase())) {
            errors.push({
              key: config.key,
              message: t(
                'config.error.mustBeBoolean',
                { key: config.key },
                { defaultValue: "Configuration '{{key}}' must be a boolean (true/false/1/0)." },
              ),
            })
          }
        }

        if (config.type === 'json') {
          try {
            JSON.parse(value)
          } catch (_error) {
            // JSON.parse throws on invalid input; the error object itself is not needed
            // because the validation failure is already recorded in the errors array below.
            errors.push({
              key: config.key,
              message: t(
                'config.error.mustBeJson',
                { key: config.key },
                { defaultValue: "Configuration '{{key}}' must be valid JSON." },
              ),
            })
          }
        }

        if (config.pattern) {
          const regex = new RegExp(config.pattern)
          if (!regex.test(value)) {
            errors.push({
              key: config.key,
              message: t(
                'config.error.patternMismatch',
                { key: config.key, pattern: config.pattern },
                { defaultValue: "Configuration '{{key}}' does not match pattern '{{pattern}}'." },
              ),
            })
          }
        }

        if (config.enum && !config.enum.includes(value)) {
          errors.push({
            key: config.key,
            message: t(
              'config.error.invalidEnum',
              { key: config.key, values: config.enum.join(', ') },
              { defaultValue: "Configuration '{{key}}' must be one of: {{values}}." },
            ),
          })
        }
      }

      return {
        valid: errors.length === 0,
        errors,
        warnings,
      }
    },
  }
}

/**
 * Default environment configuration provider.
 */
export const envProvider: ConfigProvider =
  typeof process === 'undefined' ? createProvider({}) : createProvider(process.env)

/** Default environment configuration provider. */
export const provider: ConfigProvider = envProvider
