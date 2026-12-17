/**
 * OpenFeature (OFREP) implementation of `FeatureFlagProvider`.
 *
 * Evaluates flags remotely, on any backend that speaks the OpenFeature Remote
 * Evaluation Protocol. OFREP only evaluates: it has no endpoint that reads or
 * writes a flag's definition, so the four definition methods reject.
 *
 * @module
 */

import { trackBondFailure } from '@molecule/api-analytics'
import type { FeatureFlag, FeatureFlagProvider, FlagContext } from '@molecule/api-feature-flags'

import { createClient } from './transport.js'
import type { OfrepContext, OfrepEvaluation, OpenFeatureFlagConfig } from './types.js'

/** This bond's id in `bond.failure` telemetry. */
const BOND = 'feature-flags-openfeature'

/**
 * The `FeatureFlagProvider` methods that read or write a flag's definition,
 * which OFREP cannot serve.
 */
export type OpenFeatureUnsupportedOperation = 'getFlag' | 'setFlag' | 'getAllFlags' | 'deleteFlag'

/**
 * Thrown by `getFlag()`, `setFlag()`, `getAllFlags()` and `deleteFlag()`.
 * OFREP is an evaluation protocol: flags are created, edited, listed and
 * deleted in the flag backend itself. Read a flag's state with `isEnabled()`
 * or `evaluateForUser()` instead.
 */
export class OpenFeatureUnsupportedOperationError extends Error {
  /** The method that was called. */
  readonly operation: OpenFeatureUnsupportedOperation

  /**
   * Builds the error.
   * @param operation - The method that was called.
   */
  constructor(operation: OpenFeatureUnsupportedOperation) {
    super(
      `@molecule/api-feature-flags-openfeature cannot ${operation}(): OFREP only evaluates flags. ` +
        'Read flag state with isEnabled() or evaluateForUser(), and create, edit, list or delete ' +
        'flags in your flag backend.',
    )
    this.name = 'OpenFeatureUnsupportedOperationError'
    this.operation = operation
  }
}

/**
 * Builds the rejection for a definition method and reports it, so an app that
 * calls flag CRUD on this provider shows up in telemetry.
 *
 * @param operation - The method that was called.
 * @returns The error to throw.
 */
const unsupported = (
  operation: OpenFeatureUnsupportedOperation,
): OpenFeatureUnsupportedOperationError => {
  const error = new OpenFeatureUnsupportedOperationError(operation)
  trackBondFailure({ bond: BOND, operation, error: { name: error.name } })
  return error
}

/**
 * Maps the core's evaluation context to OFREP's: `userId` becomes
 * `targetingKey` and the attributes are sent alongside it.
 *
 * @param context - The core evaluation context.
 * @returns The OFREP context.
 */
const toOfrepContext = (context?: FlagContext): OfrepContext => {
  const ofrep: OfrepContext = { ...context?.attributes }
  if (context?.userId) ofrep.targetingKey = context.userId
  return ofrep
}

/**
 * Reads an evaluation as on or off. Only a successful evaluation whose value
 * is the boolean `true` is on: an unknown flag, a failed evaluation, a flag
 * that defers to the code default and a non-boolean value are all off.
 *
 * @param evaluation - The OFREP evaluation.
 * @returns `true` if the flag is on.
 */
const isOn = (evaluation: OfrepEvaluation): boolean =>
  evaluation.errorCode === undefined && evaluation.value === true

/**
 * Creates an OpenFeature (OFREP) feature flag provider.
 *
 * @param config - Optional provider configuration; omitted fields come from the environment on each call.
 * @returns A `FeatureFlagProvider` that evaluates flags on the OFREP backend.
 */
export const createProvider = (config?: OpenFeatureFlagConfig): FeatureFlagProvider => {
  const client = createClient(config)

  return {
    async isEnabled(flag: string, context?: FlagContext): Promise<boolean> {
      return isOn(await client.evaluateFlag(flag, toOfrepContext(context)))
    },

    async getFlag(): Promise<FeatureFlag | null> {
      throw unsupported('getFlag')
    },

    async setFlag(): Promise<FeatureFlag> {
      throw unsupported('setFlag')
    },

    async getAllFlags(): Promise<FeatureFlag[]> {
      throw unsupported('getAllFlags')
    },

    async deleteFlag(): Promise<void> {
      throw unsupported('deleteFlag')
    },

    async evaluateForUser(userId: string, flags?: string[]): Promise<Record<string, boolean>> {
      const evaluations = await client.evaluateFlags(toOfrepContext({ userId }))
      const states = new Map<string, boolean>()
      for (const evaluation of evaluations) states.set(evaluation.key, isOn(evaluation))

      // A requested flag always gets an answer: one the backend did not return is off.
      if (flags && flags.length > 0) {
        return Object.fromEntries(flags.map((name) => [name, states.get(name) ?? false]))
      }
      return Object.fromEntries(states)
    },
  }
}

/** Lazily-initialized default provider instance. */
let _provider: FeatureFlagProvider | null = null

/**
 * Default OpenFeature (OFREP) feature flags provider instance. Lazily
 * initializes on first property access and reads `OPENFEATURE_BASE_URL`,
 * `OPENFEATURE_API_KEY` and `OPENFEATURE_AUTH_SCHEME` from the environment on
 * each call.
 */
export const provider: FeatureFlagProvider = new Proxy({} as FeatureFlagProvider, {
  get(_, prop, receiver) {
    if (!_provider) _provider = createProvider()
    return Reflect.get(_provider, prop, receiver)
  },
  // set trap: methods run with `this` bound to the proxy — without it, instance-state writes land on the dummy target and are lost (see api-push-notifications-web-push)
  set(_, prop, value) {
    if (!_provider) _provider = createProvider()
    return Reflect.set(_provider, prop, value)
  },
})
