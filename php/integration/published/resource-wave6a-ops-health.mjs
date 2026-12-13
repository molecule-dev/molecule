import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import { setPool, setStore } from '@molecule/api-database'
import { createPool, createStore, translateDdlToSqlite } from '@molecule/api-database-sqlite'
import * as apiKey from '@molecule/api-resource-api-key'
import * as deviceAuthToken from '@molecule/api-resource-device-auth-token'
import * as eventType from '@molecule/api-resource-event-type'
import * as firmware from '@molecule/api-resource-firmware'
import * as medication from '@molecule/api-resource-medication'
import * as meeting from '@molecule/api-resource-meeting'

const __dirname = dirname(fileURLToPath(import.meta.url))
const target = process.argv[2]

async function execDdl(pool, pkgDir, files) {
  for (const file of files) {
    const raw = readFileSync(
      join(__dirname, 'node_modules', '@molecule', pkgDir, 'src', '__setup__', file),
      'utf8',
    ).replace(/^--.*$/gm, '')
    const translated = translateDdlToSqlite(raw)
    for (const stmt of translated
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean)) {
      if (/^ALTER\s+TABLE/i.test(stmt)) continue
      await pool.query(stmt)
    }
  }
}

function makeMockRes(session = null, deviceAuth = null) {
  const rec = { status: 200, body: undefined, headers: {}, rawBody: null }
  const sess = typeof session === 'string' ? { userId: session } : session
  const locals = {}
  if (sess) locals.session = sess
  if (deviceAuth) locals.deviceAuth = deviceAuth
  const res = {
    locals,
    status(code) {
      rec.status = code
      return this
    },
    setHeader(k, v) {
      rec.headers[k] = v
      return this
    },
    json(data) {
      rec.body = data
      return this
    },
    end(data) {
      if (data !== undefined) rec.rawBody = String(data)
    },
  }
  return { res, rec }
}

async function runRouter(
  router,
  method,
  path,
  { body = {}, query = {}, params = {}, session = null, deviceAuth = null } = {},
) {
  const m = method.toLowerCase()
  const layer = router.stack.find((s) => s.route && s.route.methods[m] && s.route.path === path)
  if (!layer) throw new Error(`Route not found: ${method} ${path}`)
  const req = { method: m.toUpperCase(), path, body, query, params, headers: {} }
  const { res, rec } = makeMockRes(session, deviceAuth)
  for (const h of layer.route.stack) {
    let proceed = false
    await h.handle(req, res, (err) => {
      if (err) throw err
      proceed = true
    })
    if (!proceed) break
  }
  return rec
}

async function runApiKey() {
  const pool = createPool({ path: ':memory:' })
  setPool(pool)
  setStore(createStore(pool))
  await execDdl(pool, 'api-resource-api-key', ['api_keys.sql'])

  const u1 = '11111111-1234-4234-8234-111111111111'
  const future = new Date('2099-01-01T00:00:00.000Z')
  const past = new Date('2020-01-01T00:00:00.000Z')

  const utils = {
    defaultPrefix: apiKey.DEFAULT_PREFIX,
    plaintextBytes: apiKey.PLAINTEXT_BYTES,
    maskedTailLength: apiKey.MASKED_TAIL_LENGTH,
    hashSample: apiKey.hashPlaintextToken('tok_demo_aaaa_1111'),
    maskInferred: apiKey.maskPlaintextToken('tok_demo_aaaaaaaa1111'),
    maskOverride: apiKey.maskPlaintextToken('tok_demo_aaaaaaaa1111', 'custom_'),
    maskFallback: apiKey.maskPlaintextToken('opaque1234'),
    cteSame: apiKey.constantTimeEqual('abc123', 'abc123'),
    cteDiff: apiKey.constantTimeEqual('abc123', 'abc124'),
    cteLen: apiKey.constantTimeEqual('abc123', 'abc1234'),
    resourceName: apiKey.resource.name,
    tableName: apiKey.resource.tableName,
  }

  const created = await apiKey.createApiKey({
    user_id: u1,
    name: 'CI deploy',
    scopes: ['deploy:write', 'read'],
    prefix: 'sk_live_',
    expires_at: future,
  })
  const verified1 = await apiKey.verifyApiKey(created.plaintext)
  const verifiedWrong = await apiKey.verifyApiKey('tok_demo_wrong_0000')
  await apiKey.recordApiKeyUse(created.apiKey.id)
  const verifiedAfterUse = await apiKey.verifyApiKey(created.plaintext)

  const rotated = await apiKey.rotateApiKey(created.apiKey.id)
  const verifyOldAfterRotate = await apiKey.verifyApiKey(created.plaintext)
  const verifyNewAfterRotate = await apiKey.verifyApiKey(rotated.plaintext)

  let rotateMissingErr = null
  try {
    await apiKey.rotateApiKey('00000000-0000-4000-8000-000000000000')
  } catch (e) {
    rotateMissingErr = e.message
  }

  await apiKey.revokeApiKey(rotated.apiKey.id)
  const verifyAfterRevoke = await apiKey.verifyApiKey(rotated.plaintext)

  const expired = await apiKey.createApiKey({
    user_id: u1,
    name: 'Expired key',
    expires_at: past,
  })
  const verifyExpired = await apiKey.verifyApiKey(expired.plaintext)

  return {
    utils,
    createdPrefixOk: created.plaintext.startsWith('sk_live_'),
    createdMaskMatches:
      created.apiKey.masked === apiKey.maskPlaintextToken(created.plaintext, 'sk_live_'),
    createdHashMatches:
      created.apiKey.hashed_token === apiKey.hashPlaintextToken(created.plaintext),
    createdMeta: {
      user_id: created.apiKey.user_id,
      name: created.apiKey.name,
      scopes: created.apiKey.scopes,
      version: created.apiKey.version,
      last_used_at: created.apiKey.last_used_at,
      revoked_at: created.apiKey.revoked_at,
      expires_at: created.apiKey.expires_at?.toISOString() ?? null,
    },
    verified1Match:
      verified1 !== null && verified1.id === created.apiKey.id && verified1.name === 'CI deploy',
    verifiedWrong,
    lastUsedSetAfterRecord: verifiedAfterUse !== null && verifiedAfterUse.last_used_at !== null,
    rotatedDistinctId: rotated.apiKey.id !== created.apiKey.id,
    rotatedDefaultPrefix: rotated.plaintext.startsWith('sk_'),
    rotatedInherited: {
      user_id: rotated.apiKey.user_id,
      name: rotated.apiKey.name,
      scopes: rotated.apiKey.scopes,
      expires_at: rotated.apiKey.expires_at?.toISOString() ?? null,
    },
    verifyOldAfterRotate,
    verifyNewAfterRotateMatch:
      verifyNewAfterRotate !== null && verifyNewAfterRotate.id === rotated.apiKey.id,
    rotateMissingErr,
    verifyAfterRevoke,
    verifyExpired,
  }
}

async function runDeviceAuthToken() {
  const pool = createPool({ path: ':memory:' })
  setPool(pool)
  setStore(createStore(pool))
  await execDdl(pool, 'api-resource-device-auth-token', ['device_auth_tokens.sql'])

  const d1 = '33333333-1234-4234-8234-333333333333'
  const future = new Date('2099-01-01T00:00:00.000Z')
  const past = new Date('2020-01-01T00:00:00.000Z')

  const utils = {
    defaultPrefix: deviceAuthToken.DEFAULT_PREFIX,
    plaintextBytes: deviceAuthToken.PLAINTEXT_BYTES,
    maskedTailLength: deviceAuthToken.MASKED_TAIL_LENGTH,
    hashSample: deviceAuthToken.hashPlaintextToken('dvt_demo_aaaa_1111'),
    maskInferred: deviceAuthToken.maskPlaintextToken('dvt_demo_aaaaaaaa1111'),
    maskOverride: deviceAuthToken.maskPlaintextToken('dvt_demo_aaaaaaaa1111', 'iot_'),
    maskFallback: deviceAuthToken.maskPlaintextToken('opaque9876'),
    cteSame: deviceAuthToken.constantTimeEqual('xyz', 'xyz'),
    cteDiff: deviceAuthToken.constantTimeEqual('xyz', 'xyw'),
    cteLen: deviceAuthToken.constantTimeEqual('xyz', 'xyzw'),
    resourceName: deviceAuthToken.resource.name,
    tableName: deviceAuthToken.resource.tableName,
  }

  const issued = await deviceAuthToken.issueToken({
    device_id: d1,
    scopes: ['telemetry:write'],
    prefix: 'dvt_live_',
    expires_at: future,
  })
  const verified1 = await deviceAuthToken.verifyToken(issued.plaintext)
  const verifiedWrong = await deviceAuthToken.verifyToken('dvt_live_bogus')

  await deviceAuthToken.recordTokenUse(issued.token.id, '192.0.2.42')
  const afterIp = await deviceAuthToken.verifyToken(issued.plaintext)
  await deviceAuthToken.recordTokenUse(issued.token.id)
  const afterNoIp = await deviceAuthToken.verifyToken(issued.plaintext)

  const rotated = await deviceAuthToken.rotateToken(issued.token.id)
  const verifyOldAfterRotate = await deviceAuthToken.verifyToken(issued.plaintext)
  const verifyNewAfterRotate = await deviceAuthToken.verifyToken(rotated.plaintext)
  const listed = await deviceAuthToken.listTokens(d1)

  let rotateMissingErr = null
  try {
    await deviceAuthToken.rotateToken('00000000-0000-4000-8000-000000000000')
  } catch (e) {
    rotateMissingErr = e.message
  }

  await deviceAuthToken.revokeToken(rotated.token.id)
  const verifyAfterRevoke = await deviceAuthToken.verifyToken(rotated.plaintext)

  const expired = await deviceAuthToken.issueToken({
    device_id: d1,
    expires_at: past,
  })
  const verifyExpired = await deviceAuthToken.verifyToken(expired.plaintext)

  return {
    utils,
    issuedPrefixOk: issued.plaintext.startsWith('dvt_live_'),
    issuedMaskMatches:
      issued.token.masked === deviceAuthToken.maskPlaintextToken(issued.plaintext, 'dvt_live_'),
    issuedHashMatches:
      issued.token.hashed_token === deviceAuthToken.hashPlaintextToken(issued.plaintext),
    issuedMeta: {
      device_id: issued.token.device_id,
      scopes: issued.token.scopes,
      version: issued.token.version,
      last_used_at: issued.token.last_used_at,
      last_used_ip: issued.token.last_used_ip,
      revoked_at: issued.token.revoked_at,
      expires_at: issued.token.expires_at?.toISOString() ?? null,
    },
    verified1Match: verified1 !== null && verified1.id === issued.token.id,
    verifiedWrong,
    afterIpLastUsedSet: afterIp !== null && afterIp.last_used_at !== null,
    afterIpAddr: afterIp?.last_used_ip ?? null,
    afterNoIpPreservesIp: afterNoIp?.last_used_ip ?? null,
    rotatedDistinctId: rotated.token.id !== issued.token.id,
    rotatedDefaultPrefix: rotated.plaintext.startsWith('dvt_'),
    rotatedInherited: {
      device_id: rotated.token.device_id,
      scopes: rotated.token.scopes,
      expires_at: rotated.token.expires_at?.toISOString() ?? null,
    },
    verifyOldAfterRotate,
    verifyNewAfterRotateMatch:
      verifyNewAfterRotate !== null && verifyNewAfterRotate.id === rotated.token.id,
    listedCount: listed.length,
    listedRevokedCount: listed.filter((t) => t.revoked_at !== null).length,
    rotateMissingErr,
    verifyAfterRevoke,
    verifyExpired,
  }
}

async function runEventType() {
  const pool = createPool({ path: ':memory:' })
  setPool(pool)
  setStore(createStore(pool))
  await execDdl(pool, 'api-resource-event-type', ['event_types.sql'])

  const router = eventType.createEventTypeRouter()
  const u1 = '11111111-1234-4234-8234-111111111111'
  const u2 = '22222222-1234-4234-8234-222222222222'

  const unauth = await runRouter(router, 'GET', '/', {})
  const badSlug = await runRouter(router, 'POST', '/', {
    body: { name: 'Bad', slug: 'Bad Slug!' },
    session: u1,
  })
  const badRules = await runRouter(router, 'PUT', '/availability/rules', {
    body: [{ day_of_week: 1, start_minute: 600, end_minute: 540, timezone: 'UTC' }],
    session: u1,
  })
  const badDate = await runRouter(router, 'GET', '/by-slug/:slug/availability', {
    params: { slug: 'intro-call' },
    query: { date: '2026-02-31' },
  })

  const setRules = await runRouter(router, 'PUT', '/availability/rules', {
    body: [{ day_of_week: 1, start_minute: 540, end_minute: 720, timezone: 'America/New_York' }],
    session: u1,
  })
  const getRules = await runRouter(router, 'GET', '/availability/rules', { session: u1 })

  const created = await runRouter(router, 'POST', '/', {
    body: {
      name: 'Intro Call',
      slug: 'intro-call',
      duration_minutes: 30,
      buffer_after_minutes: 15,
      location_kind: 'video',
      location_value: { provider: 'zoom' },
    },
    session: u1,
  })
  const et1Id = created.body.id

  const dupCreate = await runRouter(router, 'POST', '/', {
    body: { name: 'Dup', slug: 'intro-call' },
    session: u1,
  })

  const bySlug = await runRouter(router, 'GET', '/by-slug/:slug', {
    params: { slug: 'intro-call' },
  })
  const availMon = await runRouter(router, 'GET', '/by-slug/:slug/availability', {
    params: { slug: 'intro-call' },
    query: { date: '2026-06-15' },
  })
  const availTue = await runRouter(router, 'GET', '/by-slug/:slug/availability', {
    params: { slug: 'intro-call' },
    query: { date: '2026-06-16' },
  })

  const getOther = await runRouter(router, 'GET', '/:id', { params: { id: et1Id }, session: u2 })
  const putOther = await runRouter(router, 'PUT', '/:id', {
    params: { id: et1Id },
    body: { name: 'Hack' },
    session: u2,
  })
  const delOther = await runRouter(router, 'DELETE', '/:id', { params: { id: et1Id }, session: u2 })

  const deactivated = await runRouter(router, 'PUT', '/:id', {
    params: { id: et1Id },
    body: { is_active: false },
    session: u1,
  })
  const bySlugInactive = await runRouter(router, 'GET', '/by-slug/:slug', {
    params: { slug: 'intro-call' },
  })
  const availInactive = await runRouter(router, 'GET', '/by-slug/:slug/availability', {
    params: { slug: 'intro-call' },
    query: { date: '2026-06-15' },
  })
  const ownerList = await runRouter(router, 'GET', '/', { session: u1 })

  const second = await runRouter(router, 'POST', '/', {
    body: { name: 'Second Call', slug: 'second-call' },
    session: u1,
  })
  const dupUpdate = await runRouter(router, 'PUT', '/:id', {
    params: { id: second.body.id },
    body: { slug: 'intro-call' },
    session: u1,
  })

  const deleted = await runRouter(router, 'DELETE', '/:id', { params: { id: et1Id }, session: u1 })
  const afterDelete = await runRouter(router, 'GET', '/:id', { params: { id: et1Id }, session: u1 })

  return {
    unauth: { status: unauth.status, error: unauth.body?.error },
    badSlugStatus: badSlug.status,
    badRulesStatus: badRules.status,
    badDateStatus: badDate.status,
    rulesCount: setRules.body.length,
    getRulesCount: getRules.body.length,
    rule0: {
      day_of_week: getRules.body[0].day_of_week,
      start_minute: getRules.body[0].start_minute,
      end_minute: getRules.body[0].end_minute,
      timezone: getRules.body[0].timezone,
    },
    createdStatus: created.status,
    createdFields: {
      name: created.body.name,
      slug: created.body.slug,
      duration_minutes: created.body.duration_minutes,
      buffer_before_minutes: created.body.buffer_before_minutes,
      buffer_after_minutes: created.body.buffer_after_minutes,
      min_notice_minutes: created.body.min_notice_minutes,
      location_kind: created.body.location_kind,
      is_active: Boolean(created.body.is_active),
      requires_confirmation: Boolean(created.body.requires_confirmation),
    },
    dupCreate: { status: dupCreate.status, error: dupCreate.body?.error },
    bySlugStatus: bySlug.status,
    bySlugName: bySlug.body?.eventType?.name,
    availMon: {
      status: availMon.status,
      duration_minutes: availMon.body.duration_minutes,
      slots: availMon.body.slots,
    },
    availTueCount: availTue.body.slots.length,
    ownership: { getOther: getOther.status, putOther: putOther.status, delOther: delOther.status },
    deactivatedActive: Boolean(deactivated.body.is_active),
    bySlugInactive: { status: bySlugInactive.status, error: bySlugInactive.body?.error },
    availInactive: { status: availInactive.status, error: availInactive.body?.error },
    ownerListCount: ownerList.body.length,
    dupUpdate: { status: dupUpdate.status, error: dupUpdate.body?.error },
    deletedStatus: deleted.status,
    afterDelete: { status: afterDelete.status, error: afterDelete.body?.error },
  }
}

async function runFirmware() {
  const pool = createPool({ path: ':memory:' })
  setPool(pool)
  setStore(createStore(pool))
  await execDdl(pool, 'api-resource-firmware', ['firmware.sql'])
  await pool.query(
    `CREATE TABLE iot_devices (id TEXT PRIMARY KEY NOT NULL, owner_id TEXT NOT NULL, firmware_version TEXT, updated_at TEXT)`,
  )
  await pool.query(
    `CREATE TABLE fleets (id TEXT PRIMARY KEY NOT NULL, owner_id TEXT NOT NULL, name TEXT NOT NULL)`,
  )
  await pool.query(
    `CREATE TABLE fleet_memberships (id TEXT PRIMARY KEY NOT NULL, fleet_id TEXT NOT NULL, device_id TEXT NOT NULL)`,
  )
  await pool.query(
    `CREATE TABLE device_commands (id TEXT PRIMARY KEY NOT NULL, device_id TEXT NOT NULL, command_type TEXT NOT NULL, payload TEXT, priority TEXT, status TEXT, result TEXT, error_message TEXT, acknowledged_at TEXT, completed_at TEXT, created_at TEXT, updated_at TEXT)`,
  )

  const u1 = '11111111-1234-4234-8234-111111111111'
  const u2 = '22222222-1234-4234-8234-222222222222'
  const d1 = 'aaaaaaaa-1234-4234-8234-111111111111'
  const d2 = 'bbbbbbbb-1234-4234-8234-222222222222'
  const d3 = 'cccccccc-1234-4234-8234-333333333333'
  const fleet1 = 'dddddddd-1234-4234-8234-444444444444'
  const mem1 = 'eeeeeeee-1234-4234-8234-555555555555'

  await pool.query(
    `INSERT INTO iot_devices (id, owner_id, firmware_version) VALUES ($1, $2, '1.0.0')`,
    [d1, u1],
  )
  await pool.query(
    `INSERT INTO iot_devices (id, owner_id, firmware_version) VALUES ($1, $2, '1.0.0')`,
    [d2, u1],
  )
  await pool.query(
    `INSERT INTO iot_devices (id, owner_id, firmware_version) VALUES ($1, $2, '1.0.0')`,
    [d3, u2],
  )
  await pool.query(`INSERT INTO fleets (id, owner_id, name) VALUES ($1, $2, 'Prod')`, [fleet1, u1])
  await pool.query(`INSERT INTO fleet_memberships (id, fleet_id, device_id) VALUES ($1, $2, $3)`, [
    mem1,
    fleet1,
    d2,
  ])

  const router = firmware.createFirmwareRouter({
    requireDeviceToken: (_req, _res, next) => next(),
  })

  const unauth = await runRouter(router, 'GET', '/', {})
  const badUrl = await runRouter(router, 'POST', '/', {
    body: { version: '2.0.0', device_type: 'sensor', download_url: 'not-a-url' },
    session: u1,
  })
  const created = await runRouter(router, 'POST', '/', {
    body: {
      version: '2.0.0',
      device_type: 'sensor',
      download_url: 'https://cdn.example.com/fw-2.0.0.bin',
      checksum: 'sha256:abc',
      file_size: 4096,
    },
    session: u1,
  })
  const fwId = created.body.id

  const getOther = await runRouter(router, 'GET', '/:id', { params: { id: fwId }, session: u2 })
  const rolloutDraft = await runRouter(router, 'POST', '/rollouts', {
    body: { firmware_id: fwId, device_ids: [d1] },
    session: u1,
  })

  const updated = await runRouter(router, 'PUT', '/:id', {
    params: { id: fwId },
    body: { release_notes: 'Security patch' },
    session: u1,
  })
  const published = await runRouter(router, 'POST', '/:id/publish', {
    params: { id: fwId },
    session: u1,
  })

  const rolloutNoTargets = await runRouter(router, 'POST', '/rollouts', {
    body: { firmware_id: fwId, device_ids: [d3] },
    session: u1,
  })

  const rollout = await runRouter(router, 'POST', '/rollouts', {
    body: { firmware_id: fwId, device_ids: [d1, d3], fleet_id: fleet1, strategy: 'canary' },
    session: u1,
  })
  const rolloutId = rollout.body.id

  const cmds = await pool.query(
    `SELECT device_id, command_type, priority, status FROM device_commands ORDER BY device_id ASC`,
  )
  const listedRollouts = await runRouter(router, 'GET', '/rollouts/list', {
    query: { firmware_id: fwId },
    session: u1,
  })

  const statusNoAuth = await runRouter(
    router,
    'POST',
    '/rollouts/:rolloutId/devices/:deviceId/status',
    {
      params: { rolloutId, deviceId: d1 },
      body: { status: 'completed' },
    },
  )
  const statusMismatch = await runRouter(
    router,
    'POST',
    '/rollouts/:rolloutId/devices/:deviceId/status',
    {
      params: { rolloutId, deviceId: d1 },
      body: { status: 'completed' },
      deviceAuth: { deviceId: d2, ownerId: u1 },
    },
  )
  const statusMissingTask = await runRouter(
    router,
    'POST',
    '/rollouts/:rolloutId/devices/:deviceId/status',
    {
      params: { rolloutId: '00000000-0000-4000-8000-000000000000', deviceId: d1 },
      body: { status: 'completed' },
      deviceAuth: { deviceId: d1, ownerId: u1 },
    },
  )

  const d1InProg = await runRouter(
    router,
    'POST',
    '/rollouts/:rolloutId/devices/:deviceId/status',
    {
      params: { rolloutId, deviceId: d1 },
      body: { status: 'in_progress' },
      deviceAuth: { deviceId: d1, ownerId: u1 },
    },
  )
  const d1Done = await runRouter(router, 'POST', '/rollouts/:rolloutId/devices/:deviceId/status', {
    params: { rolloutId, deviceId: d1 },
    body: { status: 'completed' },
    deviceAuth: { deviceId: d1, ownerId: u1 },
  })
  const midRollout = await runRouter(router, 'GET', '/rollouts/list', {
    query: { firmware_id: fwId },
    session: u1,
  })

  const d2Fail = await runRouter(router, 'POST', '/rollouts/:rolloutId/devices/:deviceId/status', {
    params: { rolloutId, deviceId: d2 },
    body: { status: 'failed', error_message: 'Checksum mismatch' },
    deviceAuth: { deviceId: d2, ownerId: u1 },
  })
  const finalRollout = await runRouter(router, 'GET', '/rollouts/list', {
    query: { firmware_id: fwId },
    session: u1,
  })

  const d1Row = await pool.query(`SELECT firmware_version FROM iot_devices WHERE id = $1`, [d1])
  const d2Row = await pool.query(`SELECT firmware_version FROM iot_devices WHERE id = $1`, [d2])

  const rollout2 = await runRouter(router, 'POST', '/rollouts', {
    body: { firmware_id: fwId, device_ids: [d2] },
    session: u1,
  })
  await runRouter(router, 'POST', '/rollouts/:rolloutId/devices/:deviceId/status', {
    params: { rolloutId: rollout2.body.id, deviceId: d2 },
    body: { status: 'completed' },
    deviceAuth: { deviceId: d2, ownerId: u1 },
  })
  const completedRollouts = await runRouter(router, 'GET', '/rollouts/list', {
    query: { status: 'completed' },
    session: u1,
  })

  return {
    unauth: { status: unauth.status, error: unauth.body?.error },
    badUrlStatus: badUrl.status,
    created: {
      status: created.status,
      version: created.body.version,
      file_size: created.body.file_size,
      fwStatus: created.body.status,
    },
    getOther: { status: getOther.status, error: getOther.body?.error },
    rolloutDraft: { status: rolloutDraft.status, error: rolloutDraft.body?.error },
    updatedNotes: updated.body.release_notes,
    published: {
      status: published.status,
      fwStatus: published.body.status,
      hasReleasedAt: published.body.released_at !== null,
    },
    rolloutNoTargets: { status: rolloutNoTargets.status, error: rolloutNoTargets.body?.error },
    rollout: {
      status: rollout.status,
      strategy: rollout.body.strategy,
      rolloutStatus: rollout.body.status,
      target_count: rollout.body.target_count,
      device_ids: rollout.body.device_ids,
      progress_percent: rollout.body.progress_percent,
    },
    commands: cmds.rows,
    listedRolloutsCount: listedRollouts.body.length,
    statusNoAuth: {
      status: statusNoAuth.status,
      error: statusNoAuth.body?.error,
      cacheControl: statusNoAuth.headers['Cache-Control'],
    },
    statusMismatch: { status: statusMismatch.status, error: statusMismatch.body?.error },
    statusMissingTask: { status: statusMissingTask.status, error: statusMissingTask.body?.error },
    d1InProg: { status: d1InProg.status, body: d1InProg.body },
    d1Done: { status: d1Done.status, body: d1Done.body },
    midRollout: {
      completed_count: midRollout.body[0].completed_count,
      failed_count: midRollout.body[0].failed_count,
      progress_percent: midRollout.body[0].progress_percent,
      status: midRollout.body[0].status,
    },
    d2Fail: { status: d2Fail.status, body: d2Fail.body },
    finalRollout: {
      completed_count: finalRollout.body[0].completed_count,
      failed_count: finalRollout.body[0].failed_count,
      progress_percent: finalRollout.body[0].progress_percent,
      status: finalRollout.body[0].status,
    },
    d1FwVersion: d1Row.rows[0].firmware_version,
    d2FwVersionAfterFail: d2Row.rows[0].firmware_version,
    completedRolloutStatus: completedRollouts.body[0]?.status ?? null,
    completedRolloutProgress: completedRollouts.body[0]?.progress_percent ?? null,
  }
}

async function runMedication() {
  const pool = createPool({ path: ':memory:' })
  setPool(pool)
  setStore(createStore(pool))
  await execDdl(pool, 'api-resource-medication', ['medications.sql'])

  const router = medication.createMedicationRouter()
  const u1 = '11111111-1234-4234-8234-111111111111'
  const u2 = '22222222-1234-4234-8234-222222222222'

  const unauth = await runRouter(router, 'GET', '/', {})
  const badTime = await runRouter(router, 'POST', '/', {
    body: { name: 'Metformin', dosage: '500 mg', times_of_day: ['9am'] },
    session: u1,
  })
  const badStart = await runRouter(router, 'POST', '/', {
    body: { name: 'Metformin', dosage: '500 mg', start_date: '2026-02-31' },
    session: u1,
  })
  const emptyAdherence = await runRouter(router, 'GET', '/adherence', {
    query: { from: '2026-06-01', to: '2026-06-30' },
    session: u1,
  })
  const badAdherence = await runRouter(router, 'GET', '/adherence', {
    query: { from: '2026-02-31' },
    session: u1,
  })

  const created = await runRouter(router, 'POST', '/', {
    body: {
      name: 'Metformin',
      dosage: '500 mg',
      frequency: 'twice_daily',
      times_of_day: ['08:00', '20:00'],
      start_date: '2026-06-01',
    },
    session: u1,
  })
  const medId = created.body.id

  const getOther = await runRouter(router, 'GET', '/:id', { params: { id: medId }, session: u2 })
  const logOther = await runRouter(router, 'POST', '/:id/logs', {
    params: { id: medId },
    body: { status: 'taken' },
    session: u2,
  })
  const listLogsOther = await runRouter(router, 'GET', '/:id/logs', {
    params: { id: medId },
    session: u2,
  })

  const updated = await runRouter(router, 'PUT', '/:id', {
    params: { id: medId },
    body: { dosage: '1000 mg', is_active: false },
    session: u1,
  })
  const ownerList = await runRouter(router, 'GET', '/', { session: u1 })

  await runRouter(router, 'POST', '/:id/logs', {
    params: { id: medId },
    body: { status: 'taken', taken_at: '2026-06-10T08:00:00.000Z' },
    session: u1,
  })
  await runRouter(router, 'POST', '/:id/logs', {
    params: { id: medId },
    body: { status: 'taken', taken_at: '2026-06-10T20:00:00.000Z' },
    session: u1,
  })
  await runRouter(router, 'POST', '/:id/logs', {
    params: { id: medId },
    body: { status: 'missed', taken_at: '2026-06-11T08:00:00.000Z' },
    session: u1,
  })
  await runRouter(router, 'POST', '/:id/logs', {
    params: { id: medId },
    body: { status: 'skipped', taken_at: '2026-06-11T20:00:00.000Z' },
    session: u1,
  })

  const logs = await runRouter(router, 'GET', '/:id/logs', {
    params: { id: medId },
    query: { from: '2026-06-10T00:00:00.000Z', to: '2026-06-11T23:59:59.000Z' },
    session: u1,
  })
  const badLogQuery = await runRouter(router, 'GET', '/:id/logs', {
    params: { id: medId },
    query: { from: 'not-a-date' },
    session: u1,
  })
  const adherence = await runRouter(router, 'GET', '/adherence', {
    query: { from: '2026-06-10T00:00:00.000Z', to: '2026-06-11T23:59:59.000Z' },
    session: u1,
  })

  const deleted = await runRouter(router, 'DELETE', '/:id', { params: { id: medId }, session: u1 })
  const afterDelete = await runRouter(router, 'GET', '/:id', { params: { id: medId }, session: u1 })

  const parsedTimes =
    typeof created.body.times_of_day === 'string'
      ? JSON.parse(created.body.times_of_day)
      : created.body.times_of_day

  return {
    unauth: { status: unauth.status, error: unauth.body?.error },
    badTimeStatus: badTime.status,
    badStartStatus: badStart.status,
    emptyAdherence: { status: emptyAdherence.status, body: emptyAdherence.body },
    badAdherence: { status: badAdherence.status, body: badAdherence.body },
    created: {
      status: created.status,
      name: created.body.name,
      dosage: created.body.dosage,
      frequency: created.body.frequency,
      times_of_day: parsedTimes,
      is_active: Boolean(created.body.is_active),
    },
    ownership: {
      getOther: getOther.status,
      logOther: logOther.status,
      listLogsOther: listLogsOther.status,
    },
    updated: {
      status: updated.status,
      dosage: updated.body.dosage,
      is_active: Boolean(updated.body.is_active),
    },
    ownerListCount: ownerList.body.length,
    logStatusesDesc: logs.body.map((l) => l.status),
    badLogQuery: { status: badLogQuery.status, body: badLogQuery.body },
    adherence: { status: adherence.status, body: adherence.body },
    deletedStatus: deleted.status,
    afterDelete: { status: afterDelete.status, error: afterDelete.body?.error },
  }
}

async function runMeeting() {
  const pool = createPool({ path: ':memory:' })
  setPool(pool)
  setStore(createStore(pool))
  await execDdl(pool, 'api-resource-meeting', ['meetings.sql'])

  const router = meeting.createMeetingRouter()
  const u1 = '11111111-1234-4234-8234-111111111111'
  const u2 = '22222222-1234-4234-8234-222222222222'

  const unauth = await runRouter(router, 'GET', '/', {})
  const badTitle = await runRouter(router, 'POST', '/', { body: { title: '' }, session: u1 })
  const badEmail = await runRouter(router, 'POST', '/', {
    body: { title: 'Sync', attendees: [{ name: 'Alice', email: 'not-an-email' }] },
    session: u1,
  })
  const badDate = await runRouter(router, 'POST', '/', {
    body: { title: 'Sync', scheduled_at: '2026-02-31' },
    session: u1,
  })
  const invalidUuid = await runRouter(router, 'GET', '/:id', {
    params: { id: 'not-a-uuid' },
    session: u1,
  })

  const m1 = await runRouter(router, 'POST', '/', {
    body: {
      title: 'Sprint Planning',
      scheduled_at: '2026-08-01T10:00:00.000Z',
      attendees: [{ name: 'Alice', email: 'alice@example.com' }],
    },
    session: u1,
  })
  const m1Id = m1.body.id
  const m2 = await runRouter(router, 'POST', '/', {
    body: { title: 'Ad-hoc Notes' },
    session: u1,
  })

  const listAll = await runRouter(router, 'GET', '/', { session: u1 })
  const listScheduled = await runRouter(router, 'GET', '/', {
    query: { status: 'scheduled' },
    session: u1,
  })

  const updated = await runRouter(router, 'PUT', '/:id', {
    params: { id: m1Id },
    body: {
      started_at: '2026-08-01T10:00:00.000Z',
      ended_at: '2026-08-01T10:45:30.000Z',
      status: 'completed',
      summary: 'Aligned on Q3',
    },
    session: u1,
  })

  const getOther = await runRouter(router, 'GET', '/:id', { params: { id: m1Id }, session: u2 })
  const itemsOther = await runRouter(router, 'GET', '/:id/action-items', {
    params: { id: m1Id },
    session: u2,
  })

  const item1 = await runRouter(router, 'POST', '/:id/action-items', {
    params: { id: m1Id },
    body: { description: 'Send recap', assignee: 'Alice', due_date: '2026-08-05' },
    session: u1,
  })
  const item1Id = item1.body.id
  const itemsList = await runRouter(router, 'GET', '/:id/action-items', {
    params: { id: m1Id },
    session: u1,
  })
  const itemUpdated = await runRouter(router, 'PUT', '/:id/action-items/:itemId', {
    params: { id: m1Id, itemId: item1Id },
    body: { is_completed: true },
    session: u1,
  })
  const badItemUuid = await runRouter(router, 'PUT', '/:id/action-items/:itemId', {
    params: { id: m1Id, itemId: 'not-a-uuid' },
    body: { is_completed: true },
    session: u1,
  })
  const itemOther = await runRouter(router, 'PUT', '/:id/action-items/:itemId', {
    params: { id: m1Id, itemId: item1Id },
    body: { is_completed: false },
    session: u2,
  })
  const itemDeleted = await runRouter(router, 'DELETE', '/:id/action-items/:itemId', {
    params: { id: m1Id, itemId: item1Id },
    session: u1,
  })
  const itemsAfterDel = await runRouter(router, 'GET', '/:id/action-items', {
    params: { id: m1Id },
    session: u1,
  })

  const deleted = await runRouter(router, 'DELETE', '/:id', { params: { id: m1Id }, session: u1 })
  const afterDelete = await runRouter(router, 'GET', '/:id', { params: { id: m1Id }, session: u1 })

  const parsedAttendees =
    typeof m1.body.attendees === 'string' ? JSON.parse(m1.body.attendees) : m1.body.attendees

  return {
    unauth: { status: unauth.status, error: unauth.body?.error },
    validation: { badTitle: badTitle.status, badEmail: badEmail.status, badDate: badDate.status },
    invalidUuid: { status: invalidUuid.status, error: invalidUuid.body?.error },
    m1: {
      status: m1.status,
      meetingStatus: m1.body.status,
      duration_seconds: m1.body.duration_seconds,
      attendees: parsedAttendees,
    },
    m2: { status: m2.status, meetingStatus: m2.body.status },
    listAllTotal: listAll.body.total,
    listScheduledTotal: listScheduled.body.total,
    updated: {
      status: updated.status,
      meetingStatus: updated.body.status,
      duration_seconds: updated.body.duration_seconds,
      summary: updated.body.summary,
    },
    ownership: { getOther: getOther.status, itemsOther: itemsOther.status },
    item1: {
      status: item1.status,
      description: item1.body.description,
      assignee: item1.body.assignee,
      due_date: item1.body.due_date,
      is_completed: Boolean(item1.body.is_completed),
    },
    itemsListCount: itemsList.body.length,
    itemUpdated: {
      status: itemUpdated.status,
      is_completed: Boolean(itemUpdated.body.is_completed),
    },
    badItemUuid: { status: badItemUuid.status, error: badItemUuid.body?.error },
    itemOther: { status: itemOther.status, error: itemOther.body?.error },
    itemDeletedStatus: itemDeleted.status,
    itemsAfterDelCount: itemsAfterDel.body.length,
    deletedStatus: deleted.status,
    afterDelete: { status: afterDelete.status, error: afterDelete.body?.error },
  }
}

const runners = {
  'resource-api-key': runApiKey,
  'resource-device-auth-token': runDeviceAuthToken,
  'resource-event-type': runEventType,
  'resource-firmware': runFirmware,
  'resource-medication': runMedication,
  'resource-meeting': runMeeting,
}

const fn = runners[target]
if (!fn) {
  process.stderr.write(`Unknown target: ${target}\n`)
  process.exit(1)
}
const out = await fn()
process.stdout.write(JSON.stringify(out))
