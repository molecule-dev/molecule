import { text as readStdin } from 'node:stream/consumers'
import { bond } from '@molecule/api-bond'
import * as rxnorm from '@molecule/api-drug-database-rxnorm'
import * as off from '@molecule/api-nutrition-database-open-food-facts'
import * as fitbit from '@molecule/api-wearable-fitbit'
import * as oura from '@molecule/api-wearable-oura'

bond('logger', { trace() {}, debug() {}, info() {}, warn() {}, error() {} })

const { baseUrl } = JSON.parse(await readStdin(process.stdin))

async function capture(fn) {
  try {
    return { value: await fn() }
  } catch (err) {
    const out = { error: err instanceof Error ? err.message : String(err) }
    if (err && typeof err === 'object') {
      if ('code' in err && err.code !== undefined) out.code = err.code
      if ('retryAfterSeconds' in err) out.retryAfterSeconds = err.retryAfterSeconds
    }
    return out
  }
}

function captureSync(fn) {
  try {
    return { value: fn() }
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  }
}

function createMemoryCredStore() {
  const map = new Map()
  return {
    async read(userId, providerName) {
      return map.get(`${providerName}:${userId}`) ?? null
    },
    async write(providerName, connection) {
      map.set(`${providerName}:${connection.userId}`, connection)
    },
    async remove(userId, providerName) {
      map.delete(`${providerName}:${userId}`)
    },
    snapshot() {
      return Object.fromEntries(Array.from(map.entries()).sort(([a], [b]) => a.localeCompare(b)))
    },
  }
}

function createMemoryVerifierStore() {
  const map = new Map()
  return {
    async put(state, verifier) {
      map.set(state, verifier)
    },
    async take(state) {
      const v = map.get(state) ?? null
      map.delete(state)
      return v
    },
  }
}

const detRandom = (size) => {
  const out = new Uint8Array(size)
  for (let i = 0; i < size; i++) out[i] = (i + 1) & 0xff
  return out
}
const fixedNow = () => 1750000000000

// ---------- 1. RxNorm ----------
const rx = rxnorm.createProvider({ baseUrl: `${baseUrl}/rxnorm/` })
const rx404 = rxnorm.createProvider({ baseUrl: `${baseUrl}/rxnorm-404` })
const rx410 = rxnorm.createProvider({ baseUrl: `${baseUrl}/rxnorm-410` })
const rx503 = rxnorm.createProvider({ baseUrl: `${baseUrl}/rxnorm-503` })
const rx500 = rxnorm.createProvider({ baseUrl: `${baseUrl}/rxnorm-500` })

const rxnormResult = {
  searchEmpty: await capture(() => rx.searchDrug('   ')),
  search: await capture(() => rx.searchDrug('metformin 500')),
  getDrugFull: await capture(() => rx.getDrug('860975')),
  getDrugRelatedFail: await capture(() => rx.getDrug('brand-only')),
  getDrugMissing: await capture(() => rx.getDrug('missing')),
  interactionsTooFew: await capture(() => rx.checkInteractions(['860975'])),
  interactions: await capture(() => rx.checkInteractions(['860975', '197361'])),
  interactions404: await capture(() => rx404.checkInteractions(['1', '2'])),
  interactions410: await capture(() => rx410.checkInteractions(['1', '2'])),
  interactions503: await capture(() => rx503.checkInteractions(['1', '2'])),
  interactions500: await capture(() => rx500.checkInteractions(['1', '2'])),
  ndcs: await capture(() => rx.getNDCs('860975')),
}

// ---------- 2. Open Food Facts ----------
const offProvider = off.createProvider({
  baseUrl: `${baseUrl}/off`,
  userAgent: 'TestApp/1.0 (test@example.com)',
})
const off429 = off.createProvider({ baseUrl: `${baseUrl}/off-429` })
const off429Bad = off.createProvider({ baseUrl: `${baseUrl}/off-429-bad` })
const off500 = off.createProvider({ baseUrl: `${baseUrl}/off-500` })

const offResult = {
  search: await capture(() => offProvider.searchFood('oat milk', { limit: 5, page: 2 })),
  byBarcode: await capture(() => offProvider.getFoodByBarcode('00123456')),
  byId: await capture(() => offProvider.getFood('00123456')),
  notFound: await capture(() => offProvider.getFoodByBarcode('not-found')),
  rateLimited: await capture(() => off429.getFoodByBarcode('1')),
  rateLimitedBadHeader: await capture(() => off429Bad.getFoodByBarcode('1')),
  serverError: await capture(() => off500.getFoodByBarcode('1')),
}

// ---------- 3. Fitbit ----------
const fbStore = createMemoryCredStore()
const fbVerifiers = createMemoryVerifierStore()
const fb = fitbit.createProvider({
  clientId: 'fb-client',
  clientSecret: 'fb-secret',
  redirectUri: 'https://app.example.test/auth/fitbit/callback',
  credentialsStore: fbStore,
  codeVerifierStore: fbVerifiers,
  apiBaseUrl: `${baseUrl}/fitbit`,
  authorizeUrl: 'https://www.fitbit.com/oauth2/authorize',
  tokenUrl: `${baseUrl}/fitbit-token`,
  revokeUrl: `${baseUrl}/fitbit-revoke`,
  randomBytes: detRandom,
  now: fixedNow,
})
const fbPublic = fitbit.createProvider({
  clientId: 'fb-pub-client',
  redirectUri: 'https://app.example.test/auth/fitbit/callback',
  credentialsStore: fbStore,
  apiBaseUrl: `${baseUrl}/fitbit`,
  tokenUrl: `${baseUrl}/fitbit-token`,
  revokeUrl: `${baseUrl}/fitbit-revoke`,
  randomBytes: detRandom,
  now: fixedNow,
})

const fbAuthStart = await fb.startAuthorize()
const fbVerifier = await fbVerifiers.take(fbAuthStart.state)
await fbVerifiers.put('code-fb-1', fbVerifier)

const fbConnect = await capture(() => fb.connect('user-1', 'code-fb-1'))
const fbConnectMissingVerifier = await capture(() => fb.connect('user-1', 'code-missing'))
const fbConnectPublic = await capture(() =>
  fbPublic.connectWithVerifier('user-pub', 'code-pub', 'manual-verifier'),
)
const fbConnectMalformed = await capture(() =>
  fb.connectWithVerifier('user-bad', 'code-malformed', 'v'),
)
const fbActivity = await capture(() => fb.getDailyActivity('user-1', '2026-05-01'))
const fbSleep = await capture(() => fb.getDailySleep('user-1', '2026-05-01'))
const fbHr = await capture(() => fb.getDailyHeartRate('user-1', '2026-05-01'))
const fbWeight = await capture(() =>
  fb.getWeight('user-1', { start: '2026-04-20', end: '2026-05-01' }),
)
const fbRefresh = await capture(() => fb.refreshConnection('user-1'))

// Reactive 401 refresh
await fbStore.write('fitbit', {
  userId: 'user-401',
  providerAccountId: 'fb-u401',
  accessToken: 'fb-expired-401',
  refreshToken: 'fb-rt-401',
  connectedAt: fixedNow(),
})
const fbReactive401 = await capture(() => fb.getDailyActivity('user-401', '2026-05-01'))

// Proactive refresh
await fbStore.write('fitbit', {
  userId: 'user-stale',
  providerAccountId: 'fb-ustale',
  accessToken: 'fb-stale-tok',
  refreshToken: 'fb-rt-stale',
  expiresAt: fixedNow() - 1000,
  connectedAt: fixedNow(),
})
const fbProactive = await capture(() => fb.getDailyActivity('user-stale', '2026-05-01'))

const fbGhost = await capture(() => fb.getDailyActivity('ghost', '2026-05-01'))
await fb.disconnect('user-1')
await fb.disconnect('user-pub') // revoke fails for user-pub token, local record must still be removed

const fitbitResult = {
  providerName: fb.providerName,
  missingRedirect: captureSync(() =>
    fitbit.createProvider({ redirectUri: '', credentialsStore: fbStore }),
  ),
  authStart: fbAuthStart,
  connect: fbConnect,
  connectMissingVerifier: fbConnectMissingVerifier,
  connectPublic: fbConnectPublic,
  connectMalformed: fbConnectMalformed,
  activity: fbActivity,
  sleep: fbSleep,
  heartRate: fbHr,
  weight: fbWeight,
  refresh: fbRefresh,
  reactive401: fbReactive401,
  proactive: fbProactive,
  ghost: fbGhost,
  storeAfterDisconnect: fbStore.snapshot(),
  secrets: fitbit.wearableFitbitSecretDefinitions,
}

// ---------- 4. Oura ----------
const ouraStore = createMemoryCredStore()
const ouraP = oura.createProvider({
  clientId: 'oura-client',
  clientSecret: 'oura-secret',
  redirectUri: 'https://app.example.test/auth/oura/callback',
  credentialsStore: ouraStore,
  apiBaseUrl: `${baseUrl}/oura`,
  authorizeUrl: 'https://cloud.ouraring.com/oauth/authorize',
  tokenUrl: `${baseUrl}/oura-token`,
  revokeUrl: `${baseUrl}/oura-revoke`,
  randomBytes: detRandom,
  now: fixedNow,
})

const ouraAuthStart = ouraP.startAuthorize()
const ouraConnect = await capture(() => ouraP.connect('user-1', 'code-oura-1'))
const ouraConnectMalformed = await capture(() => ouraP.connect('user-bad', 'code-malformed'))
const ouraActivity = await capture(() => ouraP.getDailyActivity('user-1', '2026-05-01'))
const ouraActivityEmpty = await capture(() => ouraP.getDailyActivity('user-1', '2026-05-02'))
const ouraSleep = await capture(() => ouraP.getDailySleep('user-1', '2026-05-01'))
const ouraHr = await capture(() => ouraP.getDailyHeartRate('user-1', '2026-05-01'))
const ouraHrEmpty = await capture(() => ouraP.getDailyHeartRate('user-1', '2026-05-02'))
const ouraWeight = await capture(() =>
  ouraP.getWeight('user-1', { start: '2026-04-01', end: '2026-05-01' }),
)
const ouraRefresh = await capture(() => ouraP.refreshConnection('user-1'))

await ouraStore.write('oura', {
  userId: 'user-401',
  providerAccountId: '',
  accessToken: 'oura-expired-401',
  refreshToken: 'oura-rt-401',
  connectedAt: fixedNow(),
})
const ouraReactive401 = await capture(() => ouraP.getDailyActivity('user-401', '2026-05-01'))

const ouraGhost = await capture(() => ouraP.getDailyActivity('ghost', '2026-05-01'))
await ouraP.disconnect('user-1')

const ouraResult = {
  providerName: ouraP.providerName,
  missingRedirect: captureSync(() =>
    oura.createProvider({ redirectUri: '', credentialsStore: ouraStore }),
  ),
  authStart: ouraAuthStart,
  connect: ouraConnect,
  connectMalformed: ouraConnectMalformed,
  activity: ouraActivity,
  activityEmpty: ouraActivityEmpty,
  sleep: ouraSleep,
  heartRate: ouraHr,
  heartRateEmpty: ouraHrEmpty,
  weight: ouraWeight,
  refresh: ouraRefresh,
  reactive401: ouraReactive401,
  ghost: ouraGhost,
  storeAfterDisconnect: ouraStore.snapshot(),
  secrets: oura.wearableOuraSecretDefinitions,
}

console.log(
  JSON.stringify({
    rxnorm: rxnormResult,
    openFoodFacts: offResult,
    fitbit: fitbitResult,
    oura: ouraResult,
  }),
)
