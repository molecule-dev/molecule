import { bond } from '@molecule/api-bond'
import { setProvider as setConfig } from '@molecule/api-config'
import { createProvider as createConfig } from '@molecule/api-config-env'
import { type DatabasePool, type DataStore, setPool, setStore } from '@molecule/api-database'
import { type EmailTransport, setTransport } from '@molecule/api-emails'
import { provider as captureEmails } from '@molecule/api-emails-capture'
import { setAsyncProvider } from '@molecule/api-jwt/session.js'
import { createProvider as createJwt } from '@molecule/api-jwt-webcrypto'
import { setBodyParser, setJsonParserFactory } from '@molecule/api-middleware-body-parser'
import {
  jsonParserFactory,
  provider as bodyParser,
} from '@molecule/api-middleware-body-parser-hono'
import { setCookieParser, setCookieParserFactory } from '@molecule/api-middleware-cookie-parser'
import { cookieParserFactory } from '@molecule/api-middleware-cookie-parser-hono'
import { createDefaultCorsOptions, setCors, setCorsFactory } from '@molecule/api-middleware-cors'
import { corsFactory } from '@molecule/api-middleware-cors-hono'
import { setProvider as setPassword } from '@molecule/api-password'
import { provider as scrypt } from '@molecule/api-password-scrypt'
import { type RateLimitProvider, setProvider as setRateLimit } from '@molecule/api-rate-limit'
import { provider as memoryRateLimit } from '@molecule/api-rate-limit-memory'
import { deviceService } from '@molecule/api-resource-device'

/** Hosting configuration for the default Hono API bonds. */
export interface DefaultHonoBondsOptions {
  /** Database query pool for the selected runtime. */
  pool?: DatabasePool
  /** DataStore paired with the pool and created by the same database bond. */
  store?: DataStore
  /** Runtime configuration. JWT_HMAC_SECRET must contain a persistent random key. */
  env: Readonly<Record<string, string | undefined>>
  /** Email transport for account recovery. Defaults to local capture. */
  email?: EmailTransport
  /** Rate-limit provider. The default counts requests within the current process or isolate. */
  rateLimit?: RateLimitProvider
}

/**
 * Bonds the portable Hono middleware and safe session defaults with an explicit database.
 * @param options - Providers and configuration for this deployment.
 */
export function setupDefaultBonds({
  pool,
  store,
  env,
  email,
  rateLimit,
}: DefaultHonoBondsOptions): void {
  if (Boolean(pool) !== Boolean(store))
    throw new Error('Provide the database pool and store together.')
  if (!env.JWT_HMAC_SECRET) throw new Error('JWT_HMAC_SECRET is required for the Hono API.')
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
  setCookieParser(cookies)
  setCookieParserFactory(cookieParserFactory)
  setCors(cors)
  setCorsFactory(corsFactory)
}
