import crypto from 'node:crypto'
import * as agentmail from '@molecule/api-emails-inbound-agentmail'
import * as mailgun from '@molecule/api-emails-inbound-mailgun'
import * as sesInbound from '@molecule/api-emails-inbound-ses'
import * as sesOut from '@molecule/api-emails-ses'
import * as oauthApple from '@molecule/api-oauth-apple'
import * as oauthMicrosoft from '@molecule/api-oauth-microsoft'
import * as oauthClient from '@molecule/api-oauth-client-generic'
import * as fcm from '@molecule/api-push-notifications-fcm'
import * as webPush from '@molecule/api-push-notifications-web-push'

// Helper to mock global fetch cleanly
async function withFetch(handler, fn) {
  const orig = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    const req = {
      url: typeof url === 'string' ? url : url.url,
      method: (init.method || 'GET').toUpperCase(),
      headers: Object.fromEntries(new Headers(init.headers || {}).entries()),
      body:
        init.body instanceof Uint8Array
          ? Buffer.from(init.body).toString('utf8')
          : (init.body ?? null),
    }
    calls.push(req)
    return handler(req, calls.length - 1)
  }
  try {
    const result = await fn(calls)
    return { result, calls }
  } finally {
    globalThis.fetch = orig
  }
}

function jsonResp(status, data, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

// 1. AgentMail inbound
const svixSecretBytes = Buffer.from('supersecretkey1234567890')
const svixSecret = 'whsec_' + svixSecretBytes.toString('base64')
const nowSec = Math.floor(Date.now() / 1000)
const amBody = JSON.stringify({
  event_type: 'message.received',
  message: {
    inbox_id: 'inbox-1',
    message_id: '<msg-1@example.test>',
    from: 'Alice <alice@example.test>',
    to: ['support@app.test'],
    cc: ['cc@app.test'],
    subject: 'Hello',
    text: 'Body text',
    html: '<p>Body</p>',
    headers: { 'X-Custom': 'val' },
    timestamp: '2026-05-01T12:00:00.000Z',
    in_reply_to: '<prev@example.test>',
    references: ['<root@example.test>', '<prev@example.test>'],
  },
})
const svixSig = crypto
  .createHmac('sha256', svixSecretBytes)
  .update(`msg_1.${nowSec}.${amBody}`)
  .digest('base64')
process.env.AGENTMAIL_WEBHOOK_SECRET = svixSecret
process.env.AGENTMAIL_API_KEY = 'am_test_key'
delete process.env.AGENTMAIL_INBOX_ID
const amVerified = await agentmail.provider.verifySignature(
  { 'svix-id': 'msg_1', 'svix-timestamp': String(nowSec), 'svix-signature': `v1,${svixSig}` },
  amBody,
)
const amBad = await agentmail.provider.verifySignature(
  { 'svix-id': 'msg_1', 'svix-timestamp': String(nowSec), 'svix-signature': 'v1,AAAA' },
  amBody,
)
const amParsed = await agentmail.provider.parseWebhookPayload({}, amBody)
const amReply = await withFetch(
  async () => jsonResp(200, { message_id: '<reply-1@agentmail.to>' }),
  () => agentmail.provider.replyTo(amParsed, { textBody: 'Thanks!' }),
)

// 2. Mailgun inbound
const mgKey = 'mg-signing-secret'
process.env.MAILGUN_WEBHOOK_SIGNING_KEY = mgKey
const mgToken = 'tok-abc'
const mgTs = String(nowSec)
const mgSig = crypto.createHmac('sha256', mgKey).update(`${mgTs}${mgToken}`).digest('hex')
const mgForm = new URLSearchParams({
  timestamp: mgTs,
  token: mgToken,
  signature: mgSig,
  From: '"Doe, Jane" <jane@example.test>',
  To: 'team@app.test, ops@app.test',
  Subject: 'Ping',
  'Message-Id': '<mg-42@example.test>',
  'body-plain': 'Hi there',
  'body-html': '<p>Hi</p>',
  'message-headers': JSON.stringify([
    ['X-Tag', 'one'],
    ['X-Tag', 'two'],
    ['Date', 'Fri, 01 May 2026 12:00:00 +0000'],
  ]),
}).toString()
const mgVerified = await mailgun.verifySignature({}, mgForm)
const mgParsed = await mailgun.parseWebhookPayload({}, mgForm)

// 3. SES inbound
const snsTopic = 'arn:aws:sns:us-east-1:123456789012:ses-inbound'
const snsNotification = {
  Type: 'Notification',
  MessageId: 'sns-msg-1',
  TopicArn: snsTopic,
  Subject: 'Amazon SES Email Receipt Notification',
  Message: JSON.stringify({
    mail: {
      messageId: 'ses-id-99',
      timestamp: '2026-05-01T12:00:00.000Z',
      source: 'sender@example.test',
      destination: ['dest@app.test'],
      headers: [{ name: 'In-Reply-To', value: '<orig@app.test>' }],
      commonHeaders: {
        from: ['sender@example.test'],
        to: ['dest@app.test'],
        subject: 'SES test',
        messageId: '<orig-ses@example.test>',
      },
    },
  }),
  Timestamp: '2026-05-01T12:00:00.000Z',
  SignatureVersion: '2',
  Signature: 'AAAA',
  SigningCertURL: 'https://sns.us-east-1.amazonaws.com/SimpleNotificationService-abc.pem',
}
const sesCanonical = sesInbound.buildSnsCanonicalString(snsNotification)
const sesParsed = await sesInbound.parseWebhookPayload({}, JSON.stringify(snsNotification))
const sesSubConf = await sesInbound.parseWebhookPayload(
  {},
  JSON.stringify({
    Type: 'SubscriptionConfirmation',
    MessageId: 'sub-1',
    TopicArn: snsTopic,
    Message: 'confirm',
    SubscribeURL: 'https://sns.us-east-1.amazonaws.com/confirm',
    Token: 'tok',
    Timestamp: '2026-05-01T12:00:00.000Z',
    SignatureVersion: '2',
    Signature: 'AAAA',
    SigningCertURL: 'https://sns.us-east-1.amazonaws.com/SimpleNotificationService-abc.pem',
  }),
)
const sesCertAllowed = [
  sesInbound.isAllowedSigningCertUrl('https://sns.us-east-1.amazonaws.com/cert.pem'),
  sesInbound.isAllowedSigningCertUrl('https://evil.example.com/cert.pem'),
]

// 4. SES outbound export check
const sesOutInfo = {
  hasSendMail: typeof sesOut.sendMail === 'function',
  hasProvider: typeof sesOut.provider?.sendMail === 'function',
}

// 5. OAuth Apple
const { privateKey: ecPrivPem, publicKey: ecPubPem } = crypto.generateKeyPairSync('ec', {
  namedCurve: 'P-256',
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
})
const { privateKey: rsaPrivKey, publicKey: rsaPubKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
})
const rsaJwk = {
  ...rsaPubKey.export({ format: 'jwk' }),
  kid: 'apple-kid-1',
  alg: 'RS256',
  use: 'sig',
  issuer: 'https://login.microsoftonline.com/{tenantid}/v2.0',
}
process.env.OAUTH_APPLE_CLIENT_ID = 'com.example.web'
process.env.OAUTH_APPLE_TEAM_ID = 'TEAM123456'
process.env.OAUTH_APPLE_KEY_ID = 'KEY1234567'
process.env.OAUTH_APPLE_PRIVATE_KEY = ecPrivPem
process.env.APP_ORIGIN = 'https://app.example.test'
const appleAuthzUrl = oauthApple.getAuthorizationUrl({
  state: 'st-1',
  redirectUri: 'https://app.example.test/cb',
  nonce: 'n-1',
})
const appleAuthorizeUrl = oauthApple.getAuthorizeUrl({
  state: 'st-2',
  redirectUri: 'https://app.example.test/cb',
  codeChallenge: 'ignored-pkce',
})
const appleClientSecret = oauthApple.createAppleClientSecret({
  teamId: 'TEAM123456',
  clientId: 'com.example.web',
  keyId: 'KEY1234567',
  privateKey: ecPrivPem,
  lifetimeSeconds: 600,
})
function signRs256(header, payload) {
  const h = Buffer.from(JSON.stringify(header)).toString('base64url')
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url')
  const sig = crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`), rsaPrivKey).toString('base64url')
  return `${h}.${p}.${sig}`
}
const appleIdToken = signRs256(
  { alg: 'RS256', kid: 'apple-kid-1' },
  {
    iss: 'https://appleid.apple.com',
    aud: 'com.example.web',
    sub: 'apple-sub-1',
    email: 'a@icloud.test',
    email_verified: 'true',
    iat: nowSec - 10,
    exp: nowSec + 3600,
  },
)
oauthApple.resetJwksCache()
const appleVerify = await withFetch(
  async (req) => {
    if (req.url.includes('/auth/token')) {
      return jsonResp(200, { access_token: 'at-apple', id_token: appleIdToken })
    }
    return jsonResp(200, { keys: [rsaJwk] })
  },
  () => oauthApple.verify('code-1', undefined, 'https://app.example.test/cb'),
)

// 6. OAuth Microsoft
process.env.OAUTH_MICROSOFT_CLIENT_ID = 'ms-client'
process.env.OAUTH_MICROSOFT_CLIENT_SECRET = 'ms-secret'
process.env.OAUTH_MICROSOFT_TENANT_ID = 'common'
const msAuthorizeUrl = oauthMicrosoft.getAuthorizeUrl({
  state: 'ms-st',
  redirectUri: 'https://app.example.test/ms/cb',
  codeChallenge: 'ch-1',
})
const msTid = '11111111-2222-3333-4444-555555555555'
const msIdToken = signRs256(
  { alg: 'RS256', kid: 'apple-kid-1' },
  {
    iss: `https://login.microsoftonline.com/${msTid}/v2.0`,
    aud: 'ms-client',
    sub: 'ms-sub-1',
    tid: msTid,
    iat: nowSec - 10,
    exp: nowSec + 3600,
  },
)
oauthMicrosoft.clearJwksCache()
const msIdClaims = await withFetch(
  async () => jsonResp(200, { keys: [rsaJwk] }),
  () =>
    oauthMicrosoft.verifyMicrosoftIdToken(msIdToken, { tenantId: 'common', audience: 'ms-client' }),
)
const msVerify = await withFetch(
  async (req) => {
    if (req.url.includes('/oauth2/v2.0/token')) {
      return jsonResp(200, { access_token: 'ms-at-1' })
    }
    return jsonResp(200, {
      id: 'ms-u-1',
      displayName: 'Grace Hopper',
      mail: 'grace@contoso.test',
      userPrincipalName: 'grace@contoso.onmicrosoft.com',
    })
  },
  () => oauthMicrosoft.verify('ms-code', 'ver-1', 'https://app.example.test/ms/cb'),
)

// 7. OAuth Client Generic
const ocProv = oauthClient.createProvider({ clientAuthMethod: 'header' })
const ocCfg = {
  clientId: 'cid-1',
  clientSecret: 'csec-1',
  authorizationUrl: 'https://idp.example.test/authorize',
  tokenUrl: 'https://idp.example.test/token',
  revocationUrl: 'https://idp.example.test/revoke',
  redirectUri: 'https://app.example.test/cb',
  scopes: ['read', 'write'],
}
const ocAuthUrl = ocProv.getAuthorizationUrl(ocCfg, { state: 's1', codeChallenge: 'cc1' })
const ocTok = await withFetch(
  async () =>
    jsonResp(200, {
      access_token: 'tok-1',
      token_type: 'Bearer',
      refresh_token: 'ref-1',
      expires_in: 3600,
      scope: 'read write',
    }),
  () => ocProv.getToken(ocCfg, 'auth-code', { codeVerifier: 'cv1' }),
)

// 8. Push FCM
const fcmMsg = fcm.buildFcmMessage(
  'dev-tok-1',
  {
    title: 'Alert',
    options: {
      body: 'Server up',
      image: 'https://cdn.test/i.png',
      data: { count: 3, ok: true },
      tag: 't1',
      badge: '7',
    },
  },
  { ttl: 120, urgency: 'high', topic: 'ops' },
)
const fcmSilent = fcm.buildFcmMessage(
  'dev-tok-2',
  { title: 'Hidden', options: { silent: true, data: { sync: '1' } } },
  { ttl: 60 },
)

// 9. Push WebPush
const wpProv = webPush.createProvider()
const vapidKeys = wpProv.generateVapidKeys()
wpProv.configure({ email: 'ops@example.test', ...vapidKeys })

console.log(
  JSON.stringify({
    nowSec,
    agentmail: {
      verified: amVerified,
      bad: amBad,
      parsed: { ...amParsed, receivedAt: amParsed.receivedAt.toISOString() },
      reply: amReply.result,
      replyReq: amReply.calls[0],
      svixSecret,
      svixSig,
      amBody,
    },
    mailgun: {
      verified: mgVerified,
      parsed: { ...mgParsed, receivedAt: mgParsed.receivedAt.toISOString() },
      mgKey,
      mgForm,
    },
    sesInbound: {
      canonical: sesCanonical,
      parsed: { ...sesParsed, receivedAt: sesParsed.receivedAt.toISOString() },
      subConf: { ...sesSubConf, receivedAt: sesSubConf.receivedAt.toISOString() },
      certAllowed: sesCertAllowed,
      snsNotification,
    },
    sesOutInfo,
    oauthApple: {
      ecPrivPem,
      ecPubPem,
      rsaJwk,
      appleIdToken,
      authzUrl: appleAuthzUrl,
      authorizeUrl: appleAuthorizeUrl,
      clientSecretParts: appleClientSecret.split('.').length,
      verify: appleVerify.result,
    },
    oauthMicrosoft: {
      authorizeUrl: msAuthorizeUrl,
      msTid,
      msIdToken,
      idClaims: msIdClaims.result,
      verify: msVerify.result,
    },
    oauthClient: {
      authUrl: ocAuthUrl,
      token: { ...ocTok.result, expiresAt: undefined },
      reqAuthHeader: ocTok.calls[0].headers.authorization,
    },
    fcm: {
      msg: fcmMsg,
      silent: fcmSilent,
    },
    webPush: {
      publicKey: wpProv.getPublicKey(),
      keysLen: { pub: vapidKeys.publicKey.length, priv: vapidKeys.privateKey.length },
    },
  }),
)
