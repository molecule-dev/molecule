import { bond } from '@molecule/api-bond'
import { setProvider as setConfig } from '@molecule/api-config'
import { createProvider as createConfig } from '@molecule/api-config-env'
import { type DatabasePool, type DataStore, setPool, setStore } from '@molecule/api-database'
import { type EmailTransport, setTransport } from '@molecule/api-emails'
import { provider as captureEmails } from '@molecule/api-emails-capture'
import { setAsyncProvider } from '@molecule/api-jwt/session.js'
import { createProvider as createJwt } from '@molecule/api-jwt-webcrypto'
import {
  setBodyParser,
  setJsonParserFactory,
  setUploadParserFactory,
} from '@molecule/api-middleware-body-parser'
import {
  jsonParserFactory,
  provider as bodyParser,
  uploadParserFactory,
} from '@molecule/api-middleware-body-parser-fastify'
import { setCookieParser, setCookieParserFactory } from '@molecule/api-middleware-cookie-parser'
import { cookieParserFactory } from '@molecule/api-middleware-cookie-parser-fastify'
import { createDefaultCorsOptions, setCors, setCorsFactory } from '@molecule/api-middleware-cors'
import { corsFactory } from '@molecule/api-middleware-cors-fastify'
import { setProvider as setPassword } from '@molecule/api-password'
import { provider as scrypt } from '@molecule/api-password-scrypt'
import { type RateLimitProvider, setProvider as setRateLimit } from '@molecule/api-rate-limit'
import { provider as memoryRateLimit } from '@molecule/api-rate-limit-memory'
import { deviceService } from '@molecule/api-resource-device'

/** Hosting configuration for the default Fastify 5 API bonds. */
export interface DefaultFastifyBondsOptions {
  /** Database query pool for the selected database bond. */
  pool?: DatabasePool
  /** DataStore paired with the pool and created by the same database bond. */
  store?: DataStore
  /** Runtime configuration. `JWT_HMAC_SECRET` must contain a persistent random key. */
  env: Readonly<Record<string, string | undefined>>
  /** Email transport for account recovery. Defaults to local capture. */
  email?: EmailTransport
  /** Rate-limit provider. Defaults to in-process memory rate limiting. */
  rateLimit?: RateLimitProvider
}

/**
 * Bonds the Fastify 5 middleware (JSON/urlencoded/multipart body parser, cookie parser, CORS)
 * and safe session/auth defaults with an explicit or separately wired database.
 * @param options - Providers and configuration for this deployment.
 */
export function setupDefaultBonds({
  pool,
  store,
  env,
  email,
  rateLimit,
}: DefaultFastifyBondsOptions): void {
  if (Boolean(pool) !== Boolean(store)) {
    throw new Error('Provide the database pool and store together.')
  }
  if (!env.JWT_HMAC_SECRET) {
    throw new Error('JWT_HMAC_SECRET is required for the Fastify API.')
  }
  const jwt = createJwt({ secret: env.JWT_HMAC_SECRET })
  const cookies = cookieParserFactory(env.SESSION_SECRET)
  const cors = corsFactory(createDefaultCorsOptions(env))

  setConfig(createConfig({ ...env }))
  if (pool && store) {
    setPool(pool)
    setStore(store)
  }
  setAsyncProvider(jwt)
  setPassword(scrypt)
  setRateLimit(rateLimit ?? memoryRateLimit)
  setTransport(email ?? captureEmails)
  bond('device', deviceService)
  setBodyParser(bodyParser)
  setJsonParserFactory(jsonParserFactory)
  setUploadParserFactory(uploadParserFactory)
  setCookieParser(cookies)
  setCookieParserFactory(cookieParserFactory)
  setCors(cors)
  setCorsFactory(corsFactory)
}
