import { text as readStdin } from 'node:stream/consumers'
import https from 'node:https'
import { bond } from '@molecule/api-bond'
import * as moleculeSecrets from '@molecule/api-secrets-molecule'
import * as fcmPush from '@molecule/api-push-notifications-fcm'
import * as moleculePush from '@molecule/api-push-notifications-molecule'
import * as webPushBond from '@molecule/api-push-notifications-web-push'

bond('logger', { trace() {}, debug() {}, info() {}, warn() {}, error() {} })

const input = JSON.parse(await readStdin(process.stdin))
const { baseUrl, httpsBaseUrl, caPem, fcmKeyPem, vapidPub, vapidPriv, subPub, subAuth } = input

https.globalAgent.options.ca = caPem

async function capture(fn) {
  try {
    return { value: await fn() }
  } catch (err) {
    return {
      error: err instanceof Error ? err.message : String(err),
      status: err?.status ?? err?.statusCode ?? undefined,
      errorKey: err?.errorKey ?? undefined,
      fcmErrorCode: err?.fcmErrorCode ?? undefined,
      body: err?.body ?? undefined,
      endpoint: err?.endpoint ?? undefined,
    }
  }
}

// =========================================================================
// 1. @molecule/api-secrets-molecule
// =========================================================================
process.env.FALLBACK_KEY = 'from-env'
process.env.STALE_UNCACHED = 'env-uncached'

const vaultOk = moleculeSecrets.createMoleculeSecretsProvider({
  token: 'vt_test',
  appId: 'app-1',
  vaultUrl: `${baseUrl}/vault`,
  cacheTtl: 60000,
})

const vaultShort = moleculeSecrets.createMoleculeSecretsProvider({
  token: 'vt_test',
  appId: 'app-1',
  vaultUrl: `${baseUrl}/vault-flaky`,
  cacheTtl: 1,
  staleWhileError: true,
})

const vaultNoStale = moleculeSecrets.createMoleculeSecretsProvider({
  token: 'vt_test',
  appId: 'app-1',
  vaultUrl: `${baseUrl}/vault-500`,
  cacheTtl: 60000,
  staleWhileError: false,
})

const vaultDenied = moleculeSecrets.createMoleculeSecretsProvider({
  token: 'vt_bad',
  appId: 'app-1',
  vaultUrl: `${baseUrl}/vault-401`,
})

const vaultNoToken = moleculeSecrets.createMoleculeSecretsProvider({
  token: '',
  vaultUrl: `${baseUrl}/vault`,
})

const getOne = await capture(() => vaultOk.get('DB_URL'))
const getOneCached = await capture(() => vaultOk.get('DB_URL'))
const getManyMixed = await capture(() => vaultOk.getMany(['DB_URL', 'API_KEY', 'MISSING_KEY']))
const getMissingCached = await capture(() => vaultOk.get('MISSING_KEY'))
const setResult = await capture(() => vaultOk.set('NEW_KEY', 'v2'))
const deleteResult = await capture(() => vaultOk.delete('NEW_KEY'))
const invalidKeyDot = await capture(() => vaultOk.set('..', 'bad'))
const availableOk = await vaultOk.isAvailable()
const availableNoToken = await vaultNoToken.isAvailable()

// Stale-while-error: first call succeeds, wait > 1ms, second call hits 500 and serves stale + env fallback
const flakyFirst = await capture(() => vaultShort.get('FLAKY_KEY'))
await new Promise((r) => setTimeout(r, 15))
const flakyStale = await capture(() => vaultShort.getMany(['FLAKY_KEY', 'STALE_UNCACHED']))

// Env fallback when no cache and 500
const fallbackGet = await capture(() => vaultNoStale.get('FALLBACK_KEY'))
// Access denied (401) must throw, NOT fall back to env
const deniedGet = await capture(() => vaultDenied.get('FALLBACK_KEY'))
// SyncToEnv
delete process.env.SYNCED_SECRET
await vaultOk.syncToEnv(['SYNCED_SECRET'])
const syncedVal = process.env.SYNCED_SECRET

const secretsResult = {
  name: vaultOk.name,
  getOne,
  getOneCached,
  getManyMixed,
  getMissingCached,
  setResult,
  deleteResult,
  invalidKeyDot,
  availableOk,
  availableNoToken,
  flakyFirst,
  flakyStale,
  fallbackGet,
  deniedGet,
  syncedVal,
  secrets: moleculeSecrets.secretsMoleculeSecretDefinitions,
}

// =========================================================================
// 2. @molecule/api-push-notifications-fcm
// =========================================================================
const fixedNow = 1700000000
const fcmJwt = fcmPush.buildServiceAccountJwt(
  {
    clientEmail: 'svc@proj-1.iam.gserviceaccount.com',
    privateKey: fcmKeyPem,
    tokenUri: `${baseUrl}/fcm-token`,
  },
  fixedNow,
)

const fcmMsgNormal = fcmPush.buildFcmMessage(
  'dev-tok-1',
  {
    title: 'Order shipped',
    options: {
      body: 'Package #42 is out for delivery',
      image: 'https://cdn.example.com/box.png',
      icon: 'ic_box',
      tag: 'order-42',
      badge: '3',
      data: { orderId: 42, ok: true, str: 'yes' },
    },
  },
  { ttl: 300, urgency: 'high', topic: 'orders' },
  fixedNow,
)

const fcmMsgSilent = fcmPush.buildFcmMessage(
  'dev-tok-2',
  {
    title: 'Ignored',
    options: { silent: true, data: { sync: '1' } },
  },
  { ttl: 60, urgency: 'low' },
  fixedNow,
)

const fcm = fcmPush.createProvider({
  projectId: 'proj-1',
  clientEmail: 'svc@proj-1.iam.gserviceaccount.com',
  privateKey: fcmKeyPem,
  tokenUri: `${baseUrl}/fcm-token`,
  endpointBaseUrl: `${baseUrl}/fcm`,
})

const fcmSend1 = await capture(() =>
  fcm.send(
    'tok-ok',
    { title: 'Hello FCM', options: { body: 'World' } },
    { urgency: 'normal', ttl: 120 },
  ),
)
const fcmSend2Cached = await capture(() => fcm.send('tok-ok', { title: 'Cached token' }))
const fcmSendGone = await capture(() => fcm.send('tok-unregistered', { title: 'Gone device' }))
const fcmSend401 = await capture(() => fcm.send('tok-401', { title: 'Unauthorized' }))
const fcmSendAfter401 = await capture(() => fcm.send('tok-ok', { title: 'After refresh' }))
const fcmMany = await fcm.sendMany(['tok-ok', 'tok-unregistered'], { title: 'Batch' })

const fcmUnconfigured = fcmPush.createProvider()
const fcmUnconfErr = await capture(() => fcmUnconfigured.send('tok-x', { title: 'Fail' }))

const fcmResult = {
  platform: fcm.platform,
  fcmJwt,
  fcmMsgNormal,
  fcmMsgSilent,
  fcmSend1: fcmSend1.value
    ? { value: { statusCode: fcmSend1.value.statusCode, body: fcmSend1.value.body } }
    : fcmSend1,
  fcmSend2Cached: fcmSend2Cached.value
    ? { value: { statusCode: fcmSend2Cached.value.statusCode, body: fcmSend2Cached.value.body } }
    : fcmSend2Cached,
  fcmSendGone,
  fcmSend401,
  fcmSendAfter401: fcmSendAfter401.value
    ? { value: { statusCode: fcmSendAfter401.value.statusCode, body: fcmSendAfter401.value.body } }
    : fcmSend401,
  fcmMany: fcmMany.map((m) => ({
    token: m.token,
    statusCode: m.result?.statusCode,
    error: m.error?.message,
    errorStatus: m.error?.statusCode,
  })),
  fcmUnconfErr,
  secrets: fcmPush.pushNotificationsFcmSecretDefinitions,
}

// =========================================================================
// 3. @molecule/api-push-notifications-molecule
// =========================================================================
const mpushInvalidUrl = await capture(() =>
  moleculePush.createProvider({ servicesUrl: 'not-a-url', apiKey: 'mk_1' }),
)
const mpushCleartextUrl = await capture(() =>
  moleculePush.createProvider({
    servicesUrl: 'http://api.example.com/v1/services',
    apiKey: 'mk_1',
  }),
)

const mpush = moleculePush.createProvider({
  apiKey: 'mk_test_1',
  servicesUrl: `${baseUrl}/mpush`,
})
const mpushNoKey = moleculePush.createProvider({
  apiKey: '',
  servicesUrl: `${baseUrl}/mpush`,
})

const validSub = {
  endpoint: 'https://push.example.com/sub/1',
  keys: { p256dh: subPub, auth: subAuth },
}
const goneSub = {
  endpoint: 'https://push.example.com/sub/gone',
  keys: { p256dh: subPub, auth: subAuth },
}

const mpushKeyBefore = mpush.getPublicKey() ?? null
const [mpushKey1, mpushKey2] = await Promise.all([mpush.fetchPublicKey(), mpush.fetchPublicKey()])
const mpushKeyAfter = mpush.getPublicKey() ?? null

const mpushGenErr = await capture(() => mpush.generateVapidKeys())
const mpushBadSub = await capture(() =>
  mpush.send({ endpoint: '', keys: { p256dh: subPub, auth: subAuth } }, { title: 'Hi' }),
)
const mpushBadKeys = await capture(() =>
  mpush.send(
    { endpoint: 'https://a.test/s', keys: { p256dh: '', auth: subAuth } },
    { title: 'Hi' },
  ),
)
const mpushHugePayload = await capture(() => mpush.send(validSub, { title: 'x'.repeat(3100) }))
const mpushNoKeyErr = await capture(() => mpushNoKey.send(validSub, { title: 'Hi' }))
const mpushSendOk = await capture(() =>
  mpush.send(
    validSub,
    { title: 'Hello Hosted', options: { body: 'Body' } },
    { ttl: 60, urgency: 'high', topic: 't1' },
  ),
)
const mpushSendGone = await capture(() => mpush.send(goneSub, { title: 'Gone Sub' }))
const mpushMany = await mpush.sendMany([validSub, goneSub], { title: 'Batch Hosted' })

const mpush402 = moleculePush.createProvider({
  apiKey: 'mk_test_1',
  servicesUrl: `${baseUrl}/mpush-402`,
})
const mpush402Err = await capture(() => mpush402.send(validSub, { title: 'Quota' }))

const mpushNonJson = moleculePush.createProvider({
  apiKey: 'mk_test_1',
  servicesUrl: `${baseUrl}/mpush-html`,
})
const mpushNonJsonErr = await capture(() => mpushNonJson.send(validSub, { title: 'Html' }))

const moleculePushResult = {
  name: mpush.name,
  mpushInvalidUrl,
  mpushCleartextUrl,
  mpushKeyBefore,
  mpushKey1,
  mpushKey2,
  mpushKeyAfter,
  mpushGenErr,
  mpushBadSub,
  mpushBadKeys,
  mpushHugePayload,
  mpushNoKeyErr,
  mpushSendOk,
  mpushSendGone,
  mpushMany: mpushMany.map((m) => ({
    endpoint: m.subscription.endpoint,
    statusCode: m.result?.statusCode,
    error: m.error?.message,
    errorStatus: m.error?.statusCode,
  })),
  mpush402Err,
  mpushNonJsonErr,
  secrets: moleculePush.pushNotificationsMoleculeSecretDefinitions,
}

// =========================================================================
// 4. @molecule/api-push-notifications-web-push
// =========================================================================
const wpUnconf = webPushBond.createProvider()
const wpUnconfErr = await capture(() =>
  wpUnconf.send(
    { endpoint: `${httpsBaseUrl}/webpush/ok`, keys: { p256dh: subPub, auth: subAuth } },
    { title: 'Fail' },
  ),
)

const wp = webPushBond.createProvider()
const genKeys = wp.generateVapidKeys()
wp.configure({ email: 'ops@example.com', publicKey: vapidPub, privateKey: vapidPriv })
const wpPubKey = wp.getPublicKey()

const wpNegTtl = await capture(() =>
  wp.send(
    { endpoint: `${httpsBaseUrl}/webpush/ok`, keys: { p256dh: subPub, auth: subAuth } },
    { title: 'Bad TTL' },
    { ttl: -1 },
  ),
)
const wpBadUrg = await capture(() =>
  wp.send(
    { endpoint: `${httpsBaseUrl}/webpush/ok`, keys: { p256dh: subPub, auth: subAuth } },
    { title: 'Bad Urg' },
    { urgency: 'urgent' },
  ),
)
const wpBadTopic = await capture(() =>
  wp.send(
    { endpoint: `${httpsBaseUrl}/webpush/ok`, keys: { p256dh: subPub, auth: subAuth } },
    { title: 'Bad Topic' },
    { topic: 'bad topic!' },
  ),
)
const wpLongTopic = await capture(() =>
  wp.send(
    { endpoint: `${httpsBaseUrl}/webpush/ok`, keys: { p256dh: subPub, auth: subAuth } },
    { title: 'Long Topic' },
    { topic: 'a'.repeat(33) },
  ),
)

const wpSendOk = await capture(() =>
  wp.send(
    { endpoint: `${httpsBaseUrl}/webpush/ok`, keys: { p256dh: subPub, auth: subAuth } },
    { title: 'Hello WebPush', options: { body: 'Encrypted!' } },
    { ttl: 120, urgency: 'high', topic: 'news-1' },
  ),
)
const wpSendGone = await capture(() =>
  wp.send(
    { endpoint: `${httpsBaseUrl}/webpush/gone`, keys: { p256dh: subPub, auth: subAuth } },
    { title: 'Gone' },
  ),
)
const wpMany = await wp.sendMany(
  [
    { endpoint: `${httpsBaseUrl}/webpush/ok`, keys: { p256dh: subPub, auth: subAuth } },
    { endpoint: `${httpsBaseUrl}/webpush/gone`, keys: { p256dh: subPub, auth: subAuth } },
  ],
  { title: 'Batch WebPush' },
)

const webPushResult = {
  wpUnconfErr,
  genPubLen: Buffer.from(genKeys.publicKey, 'base64url').length,
  genPrivLen: Buffer.from(genKeys.privateKey, 'base64url').length,
  wpPubKey,
  wpNegTtl,
  wpBadUrg,
  wpBadTopic,
  wpLongTopic,
  wpSendOk: wpSendOk.value
    ? { value: { statusCode: wpSendOk.value.statusCode, body: wpSendOk.value.body } }
    : wpSendOk,
  wpSendGone,
  wpMany: wpMany.map((m) => ({
    endpoint: m.subscription.endpoint,
    statusCode: m.result?.statusCode,
    error: m.error?.message,
    errorStatus: m.error?.statusCode,
  })),
  secrets: webPushBond.pushNotificationsWebPushSecretDefinitions,
}

console.log(
  JSON.stringify({
    secretsMolecule: secretsResult,
    fcm: fcmResult,
    moleculePush: moleculePushResult,
    webPush: webPushResult,
  }),
)
