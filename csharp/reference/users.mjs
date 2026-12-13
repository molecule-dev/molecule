import {
  handlers,
  authorization,
  authorizers,
  getPublicProfiles,
  provisionUser,
  createAccount,
  signIn,
  checkPassword,
  issueSession,
} from '@molecule/api-resource-user'
const { AUTH_TOKEN_LOCALS_KEY } = authorization
const { rateLimitEmailChange } = authorizers
import { bond, unbond } from '@molecule/api-bond'
import { setStore } from '@molecule/api-database'
import { setProvider as setI18nProvider, simpleProvider, addTranslations } from '@molecule/api-i18n'
import { en as userEn } from '@molecule/api-locales-user'
import { createHash, randomUUID } from 'node:crypto'

setI18nProvider(simpleProvider)
addTranslations('en', userEn)
bond('logger', { trace() {}, debug() {}, info() {}, warn() {}, error() {} })

const tables = { users: new Map(), usersSecrets: new Map() }
const devices = new Map()
const deletedDeviceUsers = []
const deletedPaymentUsers = []
const analyticsEvents = []
const analyticsIdentifies = []
const sentPushes = []
let currentOAuthProfile = null
let activeTwoFactorCode = '123456'
let activeTwoFactorStep = 100
let rateBuckets = new Map()

function matches(row, where) {
  return (where ?? []).every((w) => {
    const v = row[w.field]
    if (w.operator === '=') return v !== undefined && v === w.value
    if (w.operator === '!=') return v !== w.value
    if (w.operator === 'in') return Array.isArray(w.value) && w.value.includes(v)
    if (w.operator === 'is_null') return v === null || v === undefined
    if (w.operator === '<') return typeof v === 'number' && v < w.value
    return false
  })
}

setStore({
  async findById(table, id) {
    const row = tables[table]?.get(id)
    return row ? { ...row } : null
  },
  async findOne(table, where) {
    for (const row of tables[table]?.values() ?? []) {
      if (matches(row, where)) return { ...row }
    }
    return null
  },
  async findMany(table, opts = {}) {
    const out = []
    for (const row of tables[table]?.values() ?? []) {
      if (matches(row, opts.where)) {
        if (opts.select) {
          const proj = {}
          for (const col of opts.select) proj[col] = row[col]
          out.push(proj)
        } else {
          out.push({ ...row })
        }
      }
    }
    return out
  },
  async create(table, data) {
    const map = tables[table]
    const row = { ...data }
    if (!row.id) row.id = randomUUID()
    map.set(row.id, row)
    return { data: { ...row }, affected: 1 }
  },
  async updateById(table, id, data) {
    const map = tables[table]
    const cur = map.get(id)
    if (!cur) return { data: null, affected: 0 }
    const next = { ...cur, ...data }
    map.set(id, next)
    return { data: { ...next }, affected: 1 }
  },
  async updateMany(table, where, data) {
    const map = tables[table]
    let affected = 0
    for (const [id, row] of map.entries()) {
      if (matches(row, where)) {
        map.set(id, { ...row, ...data })
        affected++
      }
    }
    return { affected }
  },
  async deleteById(table, id) {
    const existed = tables[table]?.delete(id) ?? false
    return { affected: existed ? 1 : 0 }
  },
})

bond('password', {
  async hash(pw) {
    if (Buffer.byteLength(pw, 'utf8') > 72 && pw.startsWith('BCRYPT72:')) {
      throw new RangeError('Password exceeds 72 bytes')
    }
    return `hash:${pw}`
  },
  async compare(pw, hashed) {
    return hashed === `hash:${pw}`
  },
})

bond('jwt', {
  sign(payload) {
    return `jwt:${payload.userId}:${payload.deviceId}`
  },
  async signAsync(payload) {
    return `jwt:${payload.userId}:${payload.deviceId}`
  },
  verify(token) {
    const [, userId, deviceId] = String(token).split(':')
    return { userId, deviceId }
  },
  async verifyAsync(token) {
    const [, userId, deviceId] = String(token).split(':')
    return { userId, deviceId }
  },
  decode(token) {
    const [, userId, deviceId] = String(token).split(':')
    return { userId, deviceId }
  },
})

bond('device', {
  async createOrUpdate(userId, name) {
    for (const d of devices.values()) {
      if (d.userId === userId && d.name === name) return d.id
    }
    const id = randomUUID()
    devices.set(id, { id, userId, name, pushSubscription: null })
    return id
  },
  async exists(deviceId) {
    return devices.has(deviceId)
  },
  async delete(deviceId) {
    devices.delete(deviceId)
  },
  async deleteByUserId(userId) {
    deletedDeviceUsers.push(userId)
    for (const [id, d] of devices.entries()) {
      if (d.userId === userId) devices.delete(id)
    }
  },
  async deleteOthersByUserId(userId, keepId) {
    for (const [id, d] of devices.entries()) {
      if (d.userId === userId && id !== keepId) devices.delete(id)
    }
  },
  async getWithPushSubscription(userId) {
    return [...devices.values()].filter((d) => d.userId === userId && d.pushSubscription)
  },
})

bond('paymentRecords', {
  async deleteByUserId(userId) {
    deletedPaymentUsers.push(userId)
  },
})

bond('push-notifications', {
  async send(subscription, payload) {
    sentPushes.push({ subscription, payload })
    return { statusCode: 201 }
  },
})

bond('analytics', {
  async track(evt) {
    analyticsEvents.push({
      name: evt.name,
      hasUserId: Boolean(evt.userId),
      properties: evt.properties ?? null,
    })
  },
  async identify(user) {
    analyticsIdentifies.push({
      hasUserId: Boolean(user.userId),
      email: user.email ?? null,
      name: user.name ?? null,
    })
  },
})

bond('two-factor', {
  generateSecret: () => 'SECRET',
  async getUrls() {
    return { otpauth: 'otpauth://totp/app' }
  },
  async verify({ token, afterTimeStep }) {
    if (token !== activeTwoFactorCode) return { valid: false }
    if (afterTimeStep !== undefined && activeTwoFactorStep <= afterTimeStep) return { valid: false }
    return { valid: true, timeStep: activeTwoFactorStep }
  },
})

bond('oauth', 'github', {
  async verify() {
    return currentOAuthProfile
  },
})

bond('rate-limit', {
  async consume(key, cost = 1, opts = {}) {
    const max = opts.max ?? 10
    const count = (rateBuckets.get(key) ?? 0) + cost
    rateBuckets.set(key, count)
    const remaining = Math.max(0, max - count)
    return {
      allowed: count <= max,
      remaining,
      total: max,
      resetAt: new Date(Date.now() + 900_000),
      retryAfter: count > max ? 900 : undefined,
    }
  },
})

bond('config', {
  get: (k, fb) => (k === 'OAUTH_REQUIRE_STATE' ? 'false' : fb),
})

const resource = { name: 'User', tableName: 'users' }
const createH = handlers.create(resource)
const logInH = handlers.logIn(resource)
const readSelfH = handlers.readSelf(resource)
const readH = handlers.read(resource)
const updateH = handlers.update(resource)
const updatePasswordH = handlers.updatePassword(resource)
const delH = handlers.del(resource)
const logInOAuthH = handlers.logInOAuth(resource)

function makeRes(locals = {}) {
  return {
    locals,
    headers: {},
    statusCode: 200,
    setHeader(k, v) {
      this.headers[k] = v
    },
    cookie() {},
    clearCookie() {},
    status(c) {
      this.statusCode = c
      return this
    },
    json(b) {
      this.jsonBody = b
      return this
    },
  }
}

function hashToken(raw) {
  return createHash('sha256').update(raw).digest('hex')
}

function drainEvents() {
  const ev = analyticsEvents.splice(0)
  const id = analyticsIdentifies.splice(0)
  return { events: ev, identifies: id }
}

const out = {}

// 1. Signup validation & nested body
out.signupErrors = []
for (const body of [
  null,
  [],
  'str',
  {},
  { user: { email: 'nest@example.org', password: 'password123' } },
  { username: 'bad!name', password: 'password123' },
  { email: 'bad-email', password: 'password123' },
  { email: 'short@example.org', password: 'short' },
  { email: 'long@example.org', password: 'x'.repeat(1025) },
]) {
  const r = await createH({ body, headers: {}, cookies: {} }, makeRes())
  out.signupErrors.push({
    statusCode: r.statusCode,
    errorKey: r.body?.errorKey,
    error: r.body?.error,
  })
}

// Valid signup + duplicate checks + analytics
drainEvents()
const aliceRes = await createH(
  {
    body: {
      username: 'alice',
      email: 'Alice@Example.org',
      name: 'Alice',
      password: 'password123',
      deviceName: 'Alice Phone',
      emailVerified: true,
      twoFactorEnabled: true,
      planKey: 'pro',
    },
    headers: {},
    cookies: {},
  },
  makeRes(),
)
const aliceId = aliceRes.body.props.id
const aliceDupUser = await createH(
  {
    body: { username: 'alice', email: 'other@example.org', password: 'password123' },
    headers: {},
    cookies: {},
  },
  makeRes(),
)
const aliceDupEmail = await createH(
  {
    body: { username: 'alice2', email: 'alice@example.org', password: 'password123' },
    headers: {},
    cookies: {},
  },
  makeRes(),
)
out.signup = {
  statusCode: aliceRes.statusCode,
  hasAccessToken:
    typeof aliceRes.body.accessToken === 'string' && aliceRes.body.accessToken.length > 0,
  hasUserEqualProps: JSON.stringify(aliceRes.body.user) === JSON.stringify(aliceRes.body.props),
  emailNormalized: aliceRes.body.props.email,
  emailVerifiedPresent: 'emailVerified' in aliceRes.body.props,
  twoFactorPresent: 'twoFactorEnabled' in aliceRes.body.props,
  planKeyPresent: 'planKey' in aliceRes.body.props,
  dupUser: {
    statusCode: aliceDupUser.statusCode,
    errorKey: aliceDupUser.body.errorKey,
    error: aliceDupUser.body.error,
  },
  dupEmail: {
    statusCode: aliceDupEmail.statusCode,
    errorKey: aliceDupEmail.body.errorKey,
    error: aliceDupEmail.body.error,
  },
  analytics: drainEvents(),
}

// 2. Login: nested envelopes, non-object, invalid, reset token + 2FA deferred consumption, push notify
out.loginErrors = []
for (const body of [
  null,
  [],
  'str',
  {},
  { user: { email: 'alice@example.org', password: 'password123' } },
  { credentials: { username: 'alice', passwordResetToken: 'tok' } },
  { email: 'nobody@example.org', password: 'password123' },
  { email: 'alice@example.org', password: 'wrongpassword' },
]) {
  const r = await logInH({ body, headers: {}, cookies: {} }, makeRes())
  out.loginErrors.push({
    statusCode: r.statusCode,
    errorKey: r.body?.errorKey,
    error: r.body?.error,
  })
}
out.loginErrorAnalytics = drainEvents()

// Attach push subscription to Alice's first device so login from another device notifies it.
const alicePhone = [...devices.values()].find((d) => d.userId === aliceId)
alicePhone.pushSubscription = {
  endpoint: 'https://push.example.test/sub-alice-phone',
  keys: { p256dh: 'p256-key', auth: 'auth-key' },
}
sentPushes.splice(0)
const pwLogin = await logInH(
  {
    body: { email: 'ALICE@EXAMPLE.ORG', password: 'password123', deviceName: 'Work Laptop' },
    headers: {},
    cookies: {},
  },
  makeRes(),
)
await new Promise((r) => setTimeout(r, 10))
out.passwordLogin = {
  statusCode: pwLogin.statusCode,
  analytics: drainEvents(),
  pushes: sentPushes.splice(0),
}

// Reset token login: expired, future, password-preferred (no burn), 2FA 206 (no burn) -> 200 (burn) -> reuse 403
const rawReset = 'a'.repeat(64)
tables.usersSecrets.get(aliceId).passwordResetToken = hashToken(rawReset)
tables.usersSecrets.get(aliceId).passwordResetTokenAt = new Date(
  Date.now() - 2 * 3600_000,
).toISOString()
const expiredReset = await logInH(
  { body: { email: 'alice@example.org', passwordResetToken: rawReset }, headers: {}, cookies: {} },
  makeRes(),
)

tables.usersSecrets.get(aliceId).passwordResetTokenAt = new Date(Date.now() + 60_000).toISOString()
const futureReset = await logInH(
  { body: { email: 'alice@example.org', passwordResetToken: rawReset }, headers: {}, cookies: {} },
  makeRes(),
)

tables.usersSecrets.get(aliceId).passwordResetTokenAt = new Date().toISOString()
drainEvents()
const pwWithReset = await logInH(
  {
    body: { email: 'alice@example.org', password: 'password123', passwordResetToken: rawReset },
    headers: {},
    cookies: {},
  },
  makeRes(),
)
const pwWithResetAnalytics = drainEvents()
const resetStillLiveAfterPw =
  tables.usersSecrets.get(aliceId).passwordResetToken === hashToken(rawReset)

// Enable 2FA on Alice and test deferred reset-token consumption
tables.users.get(aliceId).twoFactorEnabled = true
tables.usersSecrets.get(aliceId).twoFactorSecret = 'SECRET'
drainEvents()
const reset2faChallenge = await logInH(
  { body: { email: 'alice@example.org', passwordResetToken: rawReset }, headers: {}, cookies: {} },
  makeRes(),
)
const reset2faChallengeAnalytics = drainEvents()
const resetStillLiveAfter206 =
  tables.usersSecrets.get(aliceId).passwordResetToken === hashToken(rawReset)

const reset2faComplete = await logInH(
  {
    body: {
      email: 'alice@example.org',
      passwordResetToken: rawReset,
      twoFactorToken: activeTwoFactorCode,
    },
    headers: {},
    cookies: {},
  },
  makeRes(),
)
const reset2faCompleteAnalytics = drainEvents()
activeTwoFactorStep++
const resetReused = await logInH(
  {
    body: {
      email: 'alice@example.org',
      passwordResetToken: rawReset,
      twoFactorToken: activeTwoFactorCode,
    },
    headers: {},
    cookies: {},
  },
  makeRes(),
)
tables.users.get(aliceId).twoFactorEnabled = false
tables.usersSecrets.get(aliceId).twoFactorSecret = null

out.resetTokenLogin = {
  expired: { statusCode: expiredReset.statusCode, errorKey: expiredReset.body.errorKey },
  future: { statusCode: futureReset.statusCode, errorKey: futureReset.body.errorKey },
  pwWithReset: {
    statusCode: pwWithReset.statusCode,
    analytics: pwWithResetAnalytics.events,
    tokenPreserved: resetStillLiveAfterPw,
  },
  challenge206: {
    statusCode: reset2faChallenge.statusCode,
    body: reset2faChallenge.body,
    analytics: reset2faChallengeAnalytics.events,
    tokenPreserved: resetStillLiveAfter206,
  },
  complete200: {
    statusCode: reset2faComplete.statusCode,
    analytics: reset2faCompleteAnalytics.events,
  },
  reused: { statusCode: resetReused.statusCode, errorKey: resetReused.body.errorKey },
}

// 3. GET /me (header vs cookie) & GET /:id + plan + pending 2FA
bond('plans', {
  findPlan(key) {
    if (key === '') return { planKey: '' }
    if (key === 'pro')
      return { planKey: 'pro', platformKey: 'stripe', platformProductId: 'prod_pro' }
    return null
  },
  getDefaultPlan() {
    return { planKey: '' }
  },
})
const futureExp = new Date(Date.now() + 86_400_000).toISOString()
const pastExp = new Date(Date.now() - 86_400_000).toISOString()
tables.users.get(aliceId).planKey = 'pro'
tables.users.get(aliceId).planExpiresAt = futureExp
tables.users.get(aliceId).planAutoRenews = true
tables.usersSecrets.get(aliceId).pendingTwoFactorSecret = 'PENDING'

const meHeader = await readSelfH(
  {},
  makeRes({ session: { userId: aliceId }, [AUTH_TOKEN_LOCALS_KEY]: 'header-jwt-token' }),
)
const meCookie = await readSelfH({}, makeRes({ session: { userId: aliceId } }))
const readById = await readH({ params: { id: aliceId } }, makeRes({ session: { userId: aliceId } }))
const readMissing = await readH(
  { params: { id: randomUUID() } },
  makeRes({ session: { userId: aliceId } }),
)

tables.users.get(aliceId).planExpiresAt = pastExp
const meExpiredPlan = await readSelfH({}, makeRes({ session: { userId: aliceId } }))

tables.users.get(aliceId).planKey = 'removed-tier'
const meFallbackPlan = await readSelfH({}, makeRes({ session: { userId: aliceId } }))

unbond('plans')
tables.usersSecrets.get(aliceId).pendingTwoFactorSecret = null

out.reads = {
  meHeaderKeys: Object.keys(meHeader.body).sort(),
  meHeaderAccessToken: meHeader.body.accessToken,
  meHeaderPlan: { ...meHeader.body.plan, expiresAt: 'FUTURE' },
  meHeaderTwoFactor: {
    twoFactorEnabled: meHeader.body.twoFactorEnabled,
    hasPendingTwoFactor: meHeader.body.hasPendingTwoFactor,
  },
  meCookieKeys: Object.keys(meCookie.body).sort(),
  meCookieHasToken: 'accessToken' in meCookie.body,
  readByIdKeys: Object.keys(readById.body).sort(),
  readByIdHasUser: 'user' in readById.body,
  readByIdHasToken: 'accessToken' in readById.body,
  readMissing: {
    statusCode: readMissing.statusCode,
    errorKey: readMissing.body.errorKey,
    error: readMissing.body.error,
  },
  expiredPlanIsExpired: meExpiredPlan.body.plan.isExpired,
  fallbackPlan: meFallbackPlan.body.plan,
}

// 4. PATCH /:id — all fields, errors, email re-auth, oauthData, noUpdatableFields, analytics, rateLimitEmailChange
const bobRes = await createH(
  {
    body: { username: 'bob', email: 'bob@example.org', password: 'password123' },
    headers: {},
    cookies: {},
  },
  makeRes(),
)
const bobId = bobRes.body.props.id
drainEvents()

const patchCases = [
  { label: 'empty', body: {} },
  { label: 'ignoredPrivileged', body: { twoFactorEnabled: false, emailVerified: true } },
  { label: 'emptyUsername', body: { username: '   ' } },
  { label: 'badUsername', body: { username: 'bad!user' } },
  { label: 'takenUsername', body: { username: 'bob' } },
  { label: 'validUsername', body: { username: 'alice_new' } },
  { label: 'name', body: { name: 'Alice Updated' } },
  { label: 'badEmail', body: { email: 'not-an-email' } },
  { label: 'takenEmail', body: { email: 'bob@example.org' } },
  { label: 'sameEmailNoPw', body: { email: 'ALICE@example.org' } },
  { label: 'newEmailNoPw', body: { email: 'alice2@example.org' } },
  { label: 'newEmailWrongPw', body: { email: 'alice2@example.org', currentPassword: 'wrong' } },
  { label: 'newEmailOkPw', body: { email: 'alice2@example.org', currentPassword: 'password123' } },
  { label: 'clearEmailNoPw', body: { email: '' } },
  { label: 'clearEmailOkPw', body: { email: '', currentPassword: 'password123' } },
  { label: 'avatarTooLarge', body: { avatar: 'a'.repeat(262145) } },
  { label: 'avatarValid', body: { avatar: 'data:image/png;base64,AAAA' } },
  { label: 'avatarClearEmpty', body: { avatar: '' } },
  { label: 'bioTooLong', body: { bio: 'b'.repeat(1001) } },
  { label: 'bioValid', body: { bio: 'Hello bio' } },
  { label: 'bioEmpty', body: { bio: '' } },
  { label: 'bioClearNull', body: { bio: null } },
  { label: 'oauthDataNull', body: { oauthData: null } },
  { label: 'oauthDataString', body: { oauthData: 'bad' } },
  { label: 'oauthDataArray', body: { oauthData: [] } },
  { label: 'oauthDataValid', body: { oauthData: { theme: 'dark', flags: { beta: true } } } },
]
out.patch = []
for (const c of patchCases) {
  drainEvents()
  const r = await updateH({ params: { id: aliceId }, body: c.body })
  const props = r.body?.props ? { ...r.body.props } : null
  if (props && 'updatedAt' in props) props.updatedAt = 'TS'
  out.patch.push({
    label: c.label,
    statusCode: r.statusCode,
    errorKey: r.body?.errorKey ?? null,
    error: r.body?.error ?? null,
    props,
    analytics: r.statusCode === 200 ? drainEvents().events : (drainEvents(), []),
  })
}
const afterPatchSelf = await readSelfH({}, makeRes({ session: { userId: aliceId } }))
out.patchSelfStripsOAuthData = !('oauthData' in afterPatchSelf.body.props)

// Verify rateLimitEmailChange triggers 429 on 11th email request while non-email updates pass
rateBuckets = new Map()
const emailLimitStatuses = []
for (let i = 0; i < 11; i++) {
  const res = makeRes({ session: { userId: aliceId } })
  let passed = false
  await rateLimitEmailChange(
    { params: { id: aliceId }, body: { email: 'alice2@example.org' }, ip: '127.0.0.1' },
    res,
    () => {
      passed = true
    },
  )
  emailLimitStatuses.push(passed ? 200 : res.statusCode)
}
let nonEmailPassed = false
await rateLimitEmailChange(
  { params: { id: aliceId }, body: { name: 'Allowed' }, ip: '127.0.0.1' },
  makeRes({ session: { userId: aliceId } }),
  () => {
    nonEmailPassed = true
  },
)
out.emailChangeRateLimit = { statuses: emailLimitStatuses, nonEmailPassed }

// 5. OAuth login (deviceName, bio, SSRF avatar rejection, oauthData, analytics) + passwordless email & password updates
drainEvents()
currentOAuthProfile = {
  oauthServer: 'github',
  oauthId: 'gh-42',
  username: 'octocat@github',
  name: 'Octo Cat',
  email: 'octo@example.org',
  emailVerified: true,
  bio: 'GitHub bio',
  avatar: 'http://127.0.0.1/evil.png',
  oauthData: { login: 'octocat', plan: 'pro' },
}
const oauthCreate = await logInOAuthH(
  { body: { server: 'github', code: 'code1', deviceName: 'OAuth Laptop' }, cookies: {} },
  makeRes(),
)
const oauthId = oauthCreate.body.props.id
const oauthCreateAnalytics = drainEvents()
const oauthDevice = [...devices.values()].find((d) => d.userId === oauthId)

// Existing OAuth login emits user.login
const oauthAgain = await logInOAuthH(
  { body: { server: 'github', code: 'code2', deviceName: 'OAuth Tablet' }, cookies: {} },
  makeRes(),
)
const oauthAgainAnalytics = drainEvents()

// Passwordless OAuth account can change email WITHOUT currentPassword (resets emailVerified=false)
const oauthEmailPatch = await updateH({
  params: { id: oauthId },
  body: { email: 'octo-new@example.org' },
})
const oauthEmailProps = { ...oauthEmailPatch.body.props, updatedAt: 'TS' }

// Passwordless OAuth account can set password WITHOUT currentPassword + clears outstanding reset tokens + emits user.password_changed
tables.usersSecrets.get(oauthId).passwordResetToken = hashToken('outstanding-token')
tables.usersSecrets.get(oauthId).passwordResetTokenAt = new Date().toISOString()
drainEvents()
const oauthSetPw = await updatePasswordH(
  { params: { id: oauthId }, body: { newPassword: 'new-oauth-password' } },
  makeRes({ session: { userId: oauthId, deviceId: oauthDevice.id } }),
)
const oauthSetPwAnalytics = drainEvents()
const oauthResetCleared = tables.usersSecrets.get(oauthId).passwordResetToken == null

out.oauth = {
  createStatus: oauthCreate.statusCode,
  createHasOAuthDataInResp: 'oauthData' in oauthCreate.body.props,
  createAvatarRejected: oauthCreate.body.props.avatar == null,
  createBio: oauthCreate.body.props.bio,
  deviceName: oauthDevice.name,
  createAnalytics: oauthCreateAnalytics,
  againStatus: oauthAgain.statusCode,
  againAnalytics: oauthAgainAnalytics.events,
  emailPatchWithoutPw: { statusCode: oauthEmailPatch.statusCode, props: oauthEmailProps },
  setPasswordWithoutCurrent: {
    statusCode: oauthSetPw.statusCode,
    body: oauthSetPw.body,
    resetCleared: oauthResetCleared,
    analytics: oauthSetPwAnalytics.events,
  },
}

// 6. DELETE /:id calls external bonded device & paymentRecords services + analytics
deletedDeviceUsers.splice(0)
deletedPaymentUsers.splice(0)
drainEvents()
const delRes = await delH({ params: { id: bobId } })
out.del = {
  statusCode: delRes.statusCode,
  hasId: delRes.body?.props?.id === bobId,
  calledDeviceDelete: deletedDeviceUsers.includes(bobId),
  calledPaymentDelete: deletedPaymentUsers.includes(bobId),
  analytics: drainEvents().events,
}

// 7. getPublicProfiles
const emptyProfiles = await getPublicProfiles([])
const loadedProfiles = await getPublicProfiles([aliceId, aliceId, oauthId, randomUUID()])
out.publicProfiles = {
  emptySize: emptyProfiles.size,
  loadedCount: loadedProfiles.size,
  aliceKeys: Object.keys(loadedProfiles.get(aliceId)).sort(),
  aliceUsername: loadedProfiles.get(aliceId).username,
  aliceName: loadedProfiles.get(aliceId).name,
  oauthBio: loadedProfiles.get(oauthId).bio,
}

// 8. provisionUser
const p1 = await provisionUser(resource, {
  props: { username: 'seed_author', name: 'Seed Author' },
})
const p1Again = await provisionUser(resource, {
  props: { username: 'seed_author', name: 'Ignored' },
  password: 'should-not-overwrite',
})
const p2 = await provisionUser(resource, {
  props: { username: 'svc_user', email: 'Svc@Example.org' },
  password: 'service-password',
})
const pConflict = await provisionUser(resource, {
  props: { username: 'seed_author', email: 'svc@example.org' },
})
const pNoId = await provisionUser(resource, { props: { name: 'Anon' } })
const pBadUser = await provisionUser(resource, { props: { username: 'bad!user' } })
const pShortPw = await provisionUser(resource, { props: { username: 'pw_short' }, password: '123' })
const pLongPw = await provisionUser(resource, {
  props: { username: 'pw_long' },
  password: 'a'.repeat(1025),
})
const pBadEmail = await provisionUser(resource, { props: { email: 'not-email' } })
const pCompleteMissing = await provisionUser(resource, {
  props: { username: 'seed_author' },
  completeId: randomUUID(),
})
const pCompleteMismatch = await provisionUser(resource, {
  props: { username: 'wrong_user' },
  completeId: p1.id,
})
const pCompleteOAuth = await provisionUser(resource, {
  props: { username: oauthCreate.body.props.username },
  completeId: oauthId,
})
const pCompleteAddPw = await provisionUser(resource, {
  props: { username: 'seed_author' },
  password: 'completed-password',
  completeId: p1.id,
})
const pCompleteAlreadyHasPw = await provisionUser(resource, {
  props: { username: 'seed_author' },
  password: 'second-password',
  completeId: p1.id,
})

function trimProv(r) {
  return {
    status: r.status,
    hasPassword: r.hasPassword ?? null,
    reason: r.reason ?? null,
    errorKey: r.errorKey ?? null,
    error: r.error ?? null,
  }
}

out.provision = {
  createdNoPw: trimProv(p1),
  existingIdempotent: trimProv(p1Again),
  sameId: p1.id === p1Again.id,
  createdWithPw: trimProv(p2),
  conflict: trimProv(pConflict),
  noId: trimProv(pNoId),
  badUser: trimProv(pBadUser),
  shortPw: trimProv(pShortPw),
  longPw: trimProv(pLongPw),
  badEmail: { status: pBadEmail.status, reason: pBadEmail.reason, errorKey: pBadEmail.errorKey },
  completeMissing: trimProv(pCompleteMissing),
  completeMismatch: trimProv(pCompleteMismatch),
  completeOAuth: trimProv(pCompleteOAuth),
  completeAddPw: trimProv(pCompleteAddPw),
  completeAlreadyHasPw: trimProv(pCompleteAlreadyHasPw),
}

// 9. accounts helpers: createAccount, signIn, checkPassword, issueSession
const accCreateFail = await createAccount(
  { username: 'bad!acc', password: 'password123' },
  { req: { headers: {}, cookies: {} }, res: makeRes() },
)
const accCreated = await createAccount(
  {
    username: 'helper_user',
    email: 'helper@example.org',
    password: 'password123',
    deviceName: 'Helper',
  },
  { req: { headers: {}, cookies: {} }, res: makeRes() },
)
const accDup = await createAccount(
  { username: 'helper_user', password: 'password123' },
  { req: { headers: {}, cookies: {} }, res: makeRes() },
)
const accSignInBad = await signIn(
  { email: 'helper@example.org', password: 'wrong' },
  { req: { headers: {}, cookies: {} }, res: makeRes() },
)
const accSignInOk = await signIn(
  { email: 'helper@example.org', password: 'password123' },
  { req: { headers: {}, cookies: {} }, res: makeRes() },
)
tables.users.get(accCreated.user.id).twoFactorEnabled = true
tables.usersSecrets.get(accCreated.user.id).twoFactorSecret = 'SECRET'
const accSignIn2fa = await signIn(
  { email: 'helper@example.org', password: 'password123' },
  { req: { headers: {}, cookies: {} }, res: makeRes() },
)
const accSignIn2faBad = await signIn(
  { email: 'helper@example.org', password: 'password123', twoFactorToken: '000000' },
  { req: { headers: {}, cookies: {} }, res: makeRes() },
)
const pwCheckTrue = await checkPassword(accCreated.user.id, 'password123')
const pwCheckFalse = await checkPassword(accCreated.user.id, 'nope')
const pwCheckMissing = await checkPassword(randomUUID(), 'password123')
const issuedTok = await issueSession(
  accCreated.user.id,
  { req: { headers: {}, cookies: {} }, res: makeRes() },
  { deviceName: 'Issued' },
)

function trimAcc(r) {
  if (r.ok)
    return {
      ok: true,
      hasToken: typeof r.token === 'string' && r.token.length > 0,
      username: r.user.username,
    }
  return {
    ok: false,
    reason: r.reason,
    field: r.field,
    statusCode: r.statusCode,
    errorKey: r.errorKey,
    message: r.message,
  }
}

out.accounts = {
  createFail: trimAcc(accCreateFail),
  created: trimAcc(accCreated),
  dup: trimAcc(accDup),
  signInBad: trimAcc(accSignInBad),
  signInOk: trimAcc(accSignInOk),
  signIn2fa: trimAcc(accSignIn2fa),
  signIn2faBad: trimAcc(accSignIn2faBad),
  pwCheck: { pwCheckTrue, pwCheckFalse, pwCheckMissing },
  issuedHasToken: typeof issuedTok === 'string' && issuedTok.length > 0,
}

// 10. Bonded i18n translation override
addTranslations('en', {
  'user.error.invalidCredentials': 'Custom invalid login message.',
  'resource.error.unauthorized': 'Custom unauthorized message.',
})
const customLogin = await logInH(
  { body: { email: 'none@example.org', password: 'wrong' }, headers: {}, cookies: {} },
  makeRes(),
)
const customMe = await readSelfH({}, makeRes({}))
out.i18n = {
  loginError: customLogin.body.error,
  meError: customMe.body.error,
}

console.log(JSON.stringify(out))
