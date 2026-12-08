import { decodeJwt, jwtVerify, SignJWT } from 'jose'

import type { AsyncJwtProvider, JSONObject } from '@molecule/api-jwt'

/** HMAC SHA-256 configuration for signing and verifying API sessions. */
export interface WebCryptoJwtConfig {
  /** A persistent, randomly generated secret with at least 32 bytes of entropy. */
  secret: string
  /** Optional token lifetime in seconds. Defaults to seven days. */
  expiresInSeconds?: number
}

/**
 * Creates a Web Crypto session provider that accepts HS256 tokens only.
 * @param config - Application secret and session lifetime.
 * @returns The provider to register with the JWT core.
 */
export function createProvider(config: WebCryptoJwtConfig): AsyncJwtProvider {
  const secret = new TextEncoder().encode(config.secret)
  if (secret.byteLength < 32) throw new Error('JWT signing requires a secret of at least 32 bytes.')
  const expiresIn = config.expiresInSeconds ?? 60 * 60 * 24 * 7
  if (!Number.isSafeInteger(expiresIn) || expiresIn <= 0) {
    throw new Error('JWT lifetime must be a positive integer in seconds.')
  }
  return {
    async signAsync(payload: JSONObject) {
      const now = Math.floor(Date.now() / 1000)
      return new SignJWT(payload)
        .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
        .setIssuedAt(now)
        .setExpirationTime(now + expiresIn)
        .sign(secret)
    },
    async verifyAsync(token) {
      const { payload } = await jwtVerify(token, secret, {
        algorithms: ['HS256'],
        typ: 'JWT',
        requiredClaims: ['iat', 'exp'],
      })
      return payload
    },
    decode(token) {
      try {
        return decodeJwt(token)
      } catch (_error) {
        // Decoding invalid credentials is a normal failure during inspection.
        return null
      }
    },
  }
}
