import {
  expandBraceGlob,
  shellQuote,
  isEnvFilePath,
  isValidGlob,
  whitespaceTolerantReplace,
  redactSecrets,
  truncate,
} from '@molecule/api-ai-tools'
import {
  parseComposeVersion,
  isComposeVersionSufficient,
  fallbackPort,
  isContainerHealthy,
  containerStatus,
  NODE_DEPLOYMENT_IMAGE,
} from '@molecule/api-staging-docker-compose'
import {
  createSeededRandom,
  seededUUID,
  toApiPath,
  compileRoutePath,
  matchFixtureRoute,
  MAX_MOCK_DELAY_MS,
} from '@molecule/api-mock-server'
import {
  createUserFixture,
  createSessionFixture,
  createDeviceFixture,
  createMany,
  createSpy,
  createDeferred,
  createMockCache,
  randomEmail,
  randomString,
} from '@molecule/api-testing'
import {
  importCookieKey,
  serializeCookie,
  verifyCookie,
} from '@molecule/api-middleware-cookie-parser-hono'
import {
  provider as honoBodyProvider,
  jsonParserFactory as honoJsonFactory,
} from '@molecule/api-middleware-body-parser-hono'
import {
  provider as honoCorsProvider,
  corsFactory as honoCorsFactory,
} from '@molecule/api-middleware-cors-hono'
import { classifyTaggedError } from '@molecule/api-server-default-express'
import { setupDefaultBonds as honoSetupBonds } from '@molecule/api-bonds-default-hono'
import { createServer as honoCreateServer } from '@molecule/api-server-default-hono'
import { requireAuth as expressRequireAuth } from '@molecule/api-bonds-default-express'

const rng = createSeededRandom(42)
const r1 = rng()
const r2 = rng()
const uuid1 = seededUUID(createSeededRandom(1234))

const key = await importCookieKey('super-secret')
const signed = await serializeCookie(
  'sid',
  'val-1',
  { httpOnly: true, path: '/', signed: true },
  key,
)
const rawCookieVal = decodeURIComponent(signed.split(';')[0].split('=').slice(1).join('='))
const dotIdx = rawCookieVal.lastIndexOf('.')
const unsignedPart = rawCookieVal.slice(2, dotIdx)
const macPart = rawCookieVal.slice(dotIdx + 1)
const verified = await verifyCookie(unsignedPart, macPart, key)

const compiled = compileRoutePath('/users/:id')
const matched = matchFixtureRoute([compiled], 'GET', '/api/users/u-7')

const spy = createSpy((x) => x * 2)
const spyOut = spy(21)
const cache = createMockCache()
await cache.set('k', { ok: true })
const cacheVal = await cache.get('k')

console.log(
  JSON.stringify({
    aiTools: {
      brace: expandBraceGlob('src/{a,b}.ts'),
      quotedPlain: shellQuote('hello'),
      quotedSpace: shellQuote("a'b c"),
      envTrue: isEnvFilePath('.env.local'),
      envFalse: isEnvFilePath('src/app.ts'),
      validGlob: isValidGlob('**/*.ts'),
      invalidGlob: isValidGlob('src/{a,b}.ts'),
      replaced: whitespaceTolerantReplace(
        '  const a = 1;\n  const b = 2;',
        'const a = 1;',
        'const a = 9;',
      ),
      redactedHasSecret: redactSecrets('OPENAI_API_KEY=sk-1234567890abcdef1234').includes(
        '1234567890abcdef',
      ),
      truncated: truncate('abcdefghij', 6),
    },
    staging: {
      nodeImage: NODE_DEPLOYMENT_IMAGE,
      vOk: parseComposeVersion('Docker Compose version v2.29.1'),
      vSuffTrue: isComposeVersionSufficient({ major: 2, minor: 24 }),
      vSuffFalse: isComposeVersionSufficient({ major: 2, minor: 20 }),
      port1: fallbackPort(4000, 'feat-auth', 100),
      port2: fallbackPort(4000, 'fix-billing', 100),
      healthyTrue: isContainerHealthy({ Service: 'api', State: 'running', Health: 'healthy' }),
      healthyFalse: isContainerHealthy({ Service: 'api', State: 'running', Health: 'unhealthy' }),
      statusText: containerStatus({ Service: 'api', State: 'running', Health: '' }),
      statusMissing: containerStatus(undefined),
    },
    mockServer: {
      maxDelay: MAX_MOCK_DELAY_MS,
      r1,
      r2,
      uuid1,
      apiPath1: toApiPath('/items'),
      apiPath2: toApiPath('/api/items'),
      matchedId: matched?.params?.id ?? null,
    },
    testing: {
      spyOut,
      spyCount: spy.callCount,
      cacheVal,
      manyLen: createMany((i) => i, 3).length,
      userHasId: typeof createUserFixture().id === 'string',
      sessionHasExp:
        typeof createSessionFixture('u1').expiresAt === 'string' ||
        typeof createSessionFixture('u1').exp === 'number',
      deviceHasId: typeof createDeviceFixture('u1').id === 'string',
      randStrLen: randomString(12).length,
      randEmailAt: randomEmail().includes('@'),
      deferredFn: typeof createDeferred().resolve === 'function',
    },
    frameworks: {
      honoBody: typeof honoBodyProvider === 'function' && typeof honoJsonFactory === 'function',
      honoCors: typeof honoCorsProvider === 'function' && typeof honoCorsFactory === 'function',
      honoCookieVerified: verified,
      honoBondsFn: typeof honoSetupBonds === 'function',
      honoServerFn: typeof honoCreateServer === 'function',
      expressBondsFn: typeof expressRequireAuth === 'function',
      classified400:
        classifyTaggedError({ statusCode: 400, errorKey: 'bad.req', message: 'bad' })?.statusCode ??
        400,
    },
  }),
)
