/** Session JWT operations for both synchronous and asynchronous provider bonds. */

import { bond, get } from '@molecule/api-bond'

import type { AsyncJwtProvider, JSONObject, JwtPayload, JwtProvider } from './types.js'

const category = 'jwt'

type LegacyOperations = Pick<JwtProvider, 'sign' | 'verify' | 'decode'>
let legacy: LegacyOperations | undefined

/**
 * Connects the legacy entry point to the portable session interface.
 * @param operations - Synchronous operations with the legacy key defaults.
 */
export function bindLegacyOperations(operations: LegacyOperations): void {
  legacy = operations
}

/** Reads the configured synchronous operations, failing closed when no legacy bond is set. */
function legacyOperations(): LegacyOperations {
  if (!legacy) throw new Error('Load the synchronous JWT provider before using a session.')
  return legacy
}

/**
 * Signs a session synchronously with a legacy provider.
 * @param payload - Claims identifying the session.
 * @returns The signed JWT.
 * @throws {Error} When the configured provider requires asynchronous signing.
 */
export function signSync(payload: JSONObject): string {
  const provider = get<AsyncJwtProvider | JwtProvider>(category)
  if (provider && 'signAsync' in provider) {
    throw new Error('The active JWT provider is asynchronous. Await authorization.setAsync().')
  }
  return legacyOperations().sign(payload)
}

/**
 * Installs an asynchronous JWT provider in the same slot as the synchronous provider.
 * @param provider - The configured signing and verification provider.
 */
export function setAsyncProvider(provider: AsyncJwtProvider): void {
  bond(category, provider)
}

/**
 * Signs a session using whichever JWT provider the application bonded.
 * @param payload - Claims identifying the session.
 * @returns The signed JWT.
 */
export async function sign(payload: JSONObject): Promise<string> {
  const provider = get<AsyncJwtProvider | JwtProvider>(category)
  if (provider && 'signAsync' in provider) return provider.signAsync(payload)
  return legacyOperations().sign(payload)
}

/**
 * Verifies an incoming session JWT using the bonded provider.
 * @param token - Untrusted serialized JWT.
 * @returns The verified claims.
 */
export async function verify(token: string): Promise<string | JwtPayload> {
  const provider = get<AsyncJwtProvider | JwtProvider>(category)
  if (provider && 'verifyAsync' in provider) return provider.verifyAsync(token)
  return legacyOperations().verify(token)
}

/**
 * Inspects the claims of a token without establishing its authenticity.
 * @param token - Serialized JWT.
 * @returns The decoded claims or null if malformed.
 */
export async function decode(token: string): Promise<string | JwtPayload | null> {
  const provider = get<AsyncJwtProvider | JwtProvider>(category)
  if (provider && 'verifyAsync' in provider) return provider.decode(token)
  return legacyOperations().decode(token)
}
