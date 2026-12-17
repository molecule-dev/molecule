/**
 * Impersonation bond accessor and convenience functions.
 *
 * Bond packages (e.g. `@molecule/api-impersonation-default`) export a
 * `provider`; the application bonds it with `setProvider()` at startup and
 * calls `startImpersonation()`, `verifyImpersonation()`,
 * `endImpersonation()` and `listActiveImpersonations()`.
 *
 * @module
 */

import {
  bond,
  expectBond,
  get as bondGet,
  isBonded,
  require as bondRequire,
} from '@molecule/api-bond'

import type {
  ImpersonationProvider,
  ImpersonationSession,
  StartedImpersonation,
  StartImpersonationParams,
} from './types.js'

/** The bond category impersonation providers are registered under. */
export const BOND_TYPE = 'impersonation'
expectBond(BOND_TYPE)

/**
 * Registers an impersonation provider as the active singleton. Called once
 * during application startup with a bond package's `provider`.
 *
 * @param provider - The impersonation provider implementation to bond.
 */
export const setProvider = (provider: ImpersonationProvider): void => {
  bond(BOND_TYPE, provider)
}

/**
 * Retrieves the bonded impersonation provider, or `undefined` when none is
 * bonded. Use `requireProvider()` (or the convenience functions) on paths
 * that must run.
 *
 * @returns The bonded impersonation provider, or `undefined`.
 */
export const getProvider = (): ImpersonationProvider | undefined => {
  return bondGet<ImpersonationProvider>(BOND_TYPE)
}

/**
 * Checks whether an impersonation provider is currently bonded.
 *
 * @returns `true` if an impersonation provider is bonded.
 */
export const hasProvider = (): boolean => {
  return isBonded(BOND_TYPE)
}

/**
 * Retrieves the bonded impersonation provider, throwing if none is bonded.
 *
 * @returns The bonded impersonation provider.
 * @throws {Error} If no impersonation provider has been bonded.
 */
export const requireProvider = (): ImpersonationProvider => {
  try {
    return bondRequire<ImpersonationProvider>(BOND_TYPE)
  } catch (error) {
    throw new Error(
      "Impersonation provider not configured. Bond one at startup, e.g. `setProvider(provider)` with `provider` from '@molecule/api-impersonation-default'.",
      { cause: error },
    )
  }
}

/**
 * Starts an impersonation session with the bonded provider. Call it only from
 * a server route that already checked the signed-in user may impersonate,
 * with every value taken from the server side.
 *
 * @param params - The actor, the target, the reason and request metadata.
 * @returns The new session and its one-time bearer token.
 * @throws {Error} If no impersonation provider has been bonded.
 * @throws {ImpersonationError} When the request is malformed or refused by policy.
 */
export const startImpersonation = async (
  params: StartImpersonationParams,
): Promise<StartedImpersonation> => {
  return requireProvider().start(params)
}

/**
 * Resolves an impersonation bearer token to its active session with the
 * bonded provider. Call it on every request that carries the token, before
 * swapping the request's user to `session.targetUserId`.
 *
 * @param token - The token returned by `startImpersonation()`.
 * @returns The active session, or `null` when the token is not valid.
 * @throws {Error} If no impersonation provider has been bonded.
 */
export const verifyImpersonation = async (token: string): Promise<ImpersonationSession | null> => {
  return requireProvider().verify(token)
}

/**
 * Ends an impersonation session with the bonded provider. Ending is
 * idempotent: a second call resolves `null`.
 *
 * @param sessionId - The session id (`session.id`).
 * @param endedBy - Id of the user who ended the session.
 * @returns The ended session, or `null` when no open session has that id.
 * @throws {Error} If no impersonation provider has been bonded.
 */
export const endImpersonation = async (
  sessionId: string,
  endedBy?: string,
): Promise<ImpersonationSession | null> => {
  return requireProvider().end(sessionId, endedBy)
}

/**
 * Lists active impersonation sessions with the bonded provider.
 *
 * @param actorId - Only list sessions started by this actor.
 * @returns The active sessions.
 * @throws {Error} If no impersonation provider has been bonded.
 */
export const listActiveImpersonations = async (
  actorId?: string,
): Promise<ImpersonationSession[]> => {
  return requireProvider().listActive(actorId)
}
