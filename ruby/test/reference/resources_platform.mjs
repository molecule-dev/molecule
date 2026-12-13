import * as ai from '@molecule/api-ai'
import { bond, unbond, unbondAll } from '@molecule/api-bond'
import * as db from '@molecule/api-database'
import * as sqlite from '@molecule/api-database-sqlite'
import { setLogger } from '@molecule/api-logger'
import * as nc from '@molecule/api-notification-center'
import { createProvider as createNcProvider } from '@molecule/api-notification-center-database'
import * as activityFeed from '@molecule/api-resource-activity-feed'
import * as aiConv from '@molecule/api-resource-ai-conversation'
import * as aiModels from '@molecule/api-resource-ai-models'
import * as apiKey from '@molecule/api-resource-api-key'
import * as notification from '@molecule/api-resource-notification'
import * as share from '@molecule/api-resource-share'
import * as versionHistory from '@molecule/api-resource-version-history'
import * as trash from '@molecule/api-trash'

const noop = () => {}
setLogger({ trace: noop, debug: noop, info: noop, warn: noop, error: noop })

function makeReq({ params = {}, query = {}, body = {}, headers = {} } = {}) {
  const listeners = {}
  return {
    params,
    query,
    body,
    headers,
    on(ev, fn) {
      ;(listeners[ev] ||= []).push(fn)
    },
    emit(ev) {
      for (const fn of listeners[ev] ?? []) fn()
    },
  }
}

function makeRes(locals = {}) {
  const listeners = {}
  return {
    locals: { ...locals },
    statusCode: 200,
    headers: {},
    body: null,
    chunks: [],
    ended: false,
    status(n) {
      this.statusCode = n
      return this
    },
    setHeader(k, v) {
      this.headers[k] = String(v)
    },
    flushHeaders() {},
    json(data) {
      this.body = data
      this.ended = true
      return this
    },
    write(chunk) {
      this.chunks.push(String(chunk))
    },
    end() {
      this.ended = true
      return this
    },
    on(ev, fn) {
      ;(listeners[ev] ||= []).push(fn)
    },
    emit(ev) {
      for (const fn of listeners[ev] ?? []) fn()
    },
  }
}

async function callHandler(handler, opts = {}, locals = {}) {
  const req = makeReq(opts)
  const res = makeRes(locals)
  await handler(req, res)
  return { status: res.statusCode, headers: res.headers, data: res.body, chunks: res.chunks }
}

async function runAiModels() {
  const disabledModel = aiModels.MODELS.find((m) => m.disabled)
  const supersededModel = aiModels.MODELS.find((m) => m.supersededBy)
  const selectableModel = aiModels.MODELS.find((m) => aiModels.isSelectableModel(m))
  const regionModel = aiModels.MODELS.find(
    (m) => m.regionPricing && Object.keys(m.regionPricing).length > 0,
  )
  const longCtxModel = aiModels.MODELS.find((m) => m.longContextPricing)

  const syntheticScheduled = {
    id: 'test-sched',
    provider: 'deepseek',
    label: 'Test Sched',
    description: 'Scheduled test model',
    contextWindow: 128000,
    maxOutputTokens: 8192,
    supportsThinking: false,
    thinkingBudgetTokens: 0,
    thinkingConfigurable: false,
    supportsVision: false,
    supportsPromptCaching: true,
    supportsTools: true,
    inputPricePerMTok: 1,
    outputPricePerMTok: 2,
    cacheReadPricePerMTok: 0.1,
    cacheWritePricePerMTok: 1,
    regions: ['cn', 'us'],
    regionPricing: { us: { inputPricePerMTok: 3, outputPricePerMTok: 6 } },
    peakPricing: {
      windows: [{ startMinuteUtc: 1380, endMinuteUtc: 120, daysOfWeekUtc: [5] }],
      multiplier: 2,
      excludedDatesUtc: ['2026-10-02'],
    },
    longContextPricing: {
      aboveInputTokens: 100000,
      inputPricePerMTok: 5,
      outputPricePerMTok: 10,
      cacheReadPricePerMTok: 0.5,
      cacheWritePricePerMTok: 5,
    },
    scheduledPricing: {
      effectiveFrom: '2026-06-01T00:00:00.000Z',
      inputPricePerMTok: 1.5,
      outputPricePerMTok: 3,
      cacheReadPricePerMTok: 0.15,
      cacheWritePricePerMTok: 1.5,
      peakPricing: { windows: [], multiplier: 1 },
      longContextPricing: {
        aboveInputTokens: 100000,
        inputPricePerMTok: 7.5,
        outputPricePerMTok: 15,
        cacheReadPricePerMTok: 0.75,
        cacheWritePricePerMTok: 7.5,
      },
    },
    knowledgeCutoff: '2026-01-01',
  }

  const badScheduled = {
    ...syntheticScheduled,
    scheduledPricing: { ...syntheticScheduled.scheduledPricing, effectiveFrom: 'not-a-date' },
  }

  const beforeAt = new Date('2026-05-31T23:59:59.000Z')
  const exactAt = new Date('2026-06-01T00:00:00.000Z')
  const friPeak = new Date('2026-05-29T23:30:00.000Z') // Friday 23:30 UTC
  const satTail = new Date('2026-05-30T00:30:00.000Z') // Saturday 00:30 UTC (started Friday!)
  const sunOff = new Date('2026-05-31T00:30:00.000Z') // Sunday 00:30 UTC (started Saturday)
  const holidayPeak = new Date('2026-10-02T23:30:00.000Z') // Friday holiday (excluded)
  const holidayTail = new Date('2026-10-03T00:30:00.000Z') // Saturday tail of Friday holiday

  unbondAll('ai')
  const httpUnauth = await callHandler(aiModels.list, {}, {})
  const httpEmpty = await callHandler(aiModels.list, {}, { session: { userId: 'u1' } })
  bond('ai', 'anthropic', { name: 'anthropic' })
  bond('ai', 'openai', { name: 'openai' })
  const httpBonded = await callHandler(aiModels.list, {}, { session: { userId: 'u1' } })
  unbondAll('ai')

  return {
    routes: aiModels.routes,
    modelCount: aiModels.MODELS.length,
    modelIds: [...aiModels.MODEL_IDS].sort(),
    selectableChecks: {
      selectable: aiModels.isSelectableModel(selectableModel),
      disabled: disabledModel ? aiModels.isSelectableModel(disabledModel) : null,
      superseded: supersededModel ? aiModels.isSelectableModel(supersededModel) : null,
    },
    getModel: {
      selectable: aiModels.getModel(selectableModel.id)?.id ?? null,
      disabled: disabledModel ? (aiModels.getModel(disabledModel.id)?.id ?? null) : null,
      superseded: supersededModel ? (aiModels.getModel(supersededModel.id)?.id ?? null) : null,
      unknown: aiModels.getModel('does-not-exist') ?? null,
    },
    resolveSelectable: {
      selectable: aiModels.resolveSelectableModelId(selectableModel.id) ?? null,
      superseded: supersededModel
        ? (aiModels.resolveSelectableModelId(supersededModel.id) ?? null)
        : null,
      disabled: disabledModel
        ? (aiModels.resolveSelectableModelId(disabledModel.id) ?? null)
        : null,
      unknown: aiModels.resolveSelectableModelId('does-not-exist') ?? null,
    },
    byProvider: {
      anthropic: aiModels.getModelsByProvider('anthropic').map((m) => m.id),
      deepseek: aiModels.getModelsByProvider('deepseek').map((m) => m.id),
    },
    available: aiModels.getAvailableModels(['anthropic', 'deepseek']).map((m) => m.id),
    regions: {
      defaultCn: aiModels.effectiveModelRegion(syntheticScheduled),
      validUs: aiModels.effectiveModelRegion(syntheticScheduled, 'us'),
      invalidEu: aiModels.effectiveModelRegion(syntheticScheduled, 'eu'),
      emptyList: aiModels.effectiveModelRegion({ ...syntheticScheduled, regions: [] }),
      undefinedModel: aiModels.effectiveModelRegion(undefined),
      catalogRegionModel: regionModel
        ? {
            id: regionModel.id,
            defaultRegion: aiModels.effectiveModelRegion(regionModel),
            ratesDefault: aiModels.modelRegionRates(regionModel, undefined, beforeAt),
            ratesOverride: aiModels.modelRegionRates(
              regionModel,
              Object.keys(regionModel.regionPricing)[0],
              beforeAt,
            ),
          }
        : null,
    },
    pricing: {
      beforeBase: aiModels.effectiveBaseRates(syntheticScheduled, beforeAt),
      exactBase: aiModels.effectiveBaseRates(syntheticScheduled, exactAt),
      badDateBase: aiModels.effectiveBaseRates(badScheduled, exactAt),
      beforePeak: aiModels.effectivePeakPricing(syntheticScheduled, beforeAt),
      exactPeak: aiModels.effectivePeakPricing(syntheticScheduled, exactAt),
      beforeLong: aiModels.effectiveLongContextPricing(syntheticScheduled, beforeAt),
      exactLong: aiModels.effectiveLongContextPricing(syntheticScheduled, exactAt),
      projectedBefore: aiModels.withEffectivePricing(syntheticScheduled, beforeAt),
      projectedExact: aiModels.withEffectivePricing(syntheticScheduled, exactAt),
      regionUsRates: aiModels.modelRegionRates(syntheticScheduled, 'us', beforeAt, 200000),
      cnShortRates: aiModels.modelRegionRates(syntheticScheduled, 'cn', beforeAt, 100000),
      cnLongBefore: aiModels.modelRegionRates(syntheticScheduled, 'cn', beforeAt, 100001),
      cnLongExact: aiModels.modelRegionRates(syntheticScheduled, 'cn', exactAt, 100001),
      catalogLongCtx: longCtxModel
        ? {
            id: longCtxModel.id,
            atThreshold: aiModels.modelRegionRates(
              longCtxModel,
              undefined,
              beforeAt,
              longCtxModel.longContextPricing.aboveInputTokens,
            ),
            aboveThreshold: aiModels.modelRegionRates(
              longCtxModel,
              undefined,
              beforeAt,
              longCtxModel.longContextPricing.aboveInputTokens + 1,
            ),
          }
        : null,
    },
    multipliers: {
      undef: aiModels.priceMultiplierAt(undefined, friPeak),
      usOverride: aiModels.priceMultiplierAt(syntheticScheduled, friPeak, 'us'),
      friPeak: aiModels.priceMultiplierAt(syntheticScheduled, friPeak, 'cn'),
      satTail: aiModels.priceMultiplierAt(syntheticScheduled, satTail, 'cn'),
      sunOff: aiModels.priceMultiplierAt(syntheticScheduled, sunOff, 'cn'),
      afterScheduledEnd: aiModels.priceMultiplierAt(
        syntheticScheduled,
        new Date('2026-06-05T23:30:00.000Z'),
        'cn',
      ),
      holidayPeak: aiModels.priceMultiplierAt(
        { ...syntheticScheduled, scheduledPricing: undefined },
        holidayPeak,
        'cn',
      ),
      holidayTail: aiModels.priceMultiplierAt(
        { ...syntheticScheduled, scheduledPricing: undefined },
        holidayTail,
        'cn',
      ),
    },
    http: {
      unauth: { status: httpUnauth.status, data: httpUnauth.data },
      empty: { status: httpEmpty.status, data: httpEmpty.data },
      bonded: {
        status: httpBonded.status,
        ids: httpBonded.data.models.map((m) => m.id),
      },
    },
  }
}

async function runApiKey() {
  const pool = sqlite.createPool({ path: ':memory:' })
  db.setPool(pool)
  db.setStore(sqlite.createStore(pool))
  await db.query(
    "CREATE TABLE api_keys (id TEXT PRIMARY KEY,created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,user_id TEXT NOT NULL,name TEXT NOT NULL,hashed_token TEXT UNIQUE NOT NULL,masked TEXT NOT NULL,scopes JSONB NOT NULL DEFAULT '[]',last_used_at TEXT,expires_at TEXT,revoked_at TEXT,version INTEGER NOT NULL DEFAULT 1)",
  )

  const masks = [
    ['hi', undefined],
    ['sk_live_DEMO1234', undefined],
    ['pat_test_ABC_def', undefined],
    ['no-prefix', undefined],
    ['sk_live_DEMO1234', 'custom_'],
  ].map(([v, p]) => [v, p ?? null, apiKey.maskPlaintextToken(v, p), apiKey.hashPlaintextToken(v)])

  const comparisons = [
    ['', ''],
    ['abc', 'abc'],
    ['a', 'a\0'],
    ['abc', 'abd'],
    ['é', 'é'],
  ].map(([a, b]) => [a, b, apiKey.constantTimeEqual(a, b)])

  const created = await apiKey.createApiKey({
    user_id: 'user-1',
    name: 'CI Key',
    prefix: 'sk_live_',
    scopes: ['read', 'write'],
    expires_at: new Date('2099-01-02T03:04:05.321Z'),
  })
  const expired = await apiKey.createApiKey({
    user_id: 'user-2',
    name: 'Old Key',
    expires_at: new Date(0),
  })
  const verifiedValid = await apiKey.verifyApiKey(created.plaintext)
  const verifiedExpired = await apiKey.verifyApiKey(expired.plaintext)
  const verifiedMissing = await apiKey.verifyApiKey('sk_nope')
  const verifiedNonString = await apiKey.verifyApiKey(null)
  await apiKey.recordApiKeyUse(created.apiKey.id)
  const afterUse = await apiKey.verifyApiKey(created.plaintext)

  const rotated = await apiKey.rotateApiKey(created.apiKey.id)
  const verifiedOldAfterRotate = await apiKey.verifyApiKey(created.plaintext)
  const verifiedRotated = await apiKey.verifyApiKey(rotated.plaintext)
  await apiKey.revokeApiKey(rotated.apiKey.id)
  const verifiedAfterRevoke = await apiKey.verifyApiKey(rotated.plaintext)

  let rotateMissingErr = null
  try {
    await apiKey.rotateApiKey('missing-id')
  } catch (e) {
    rotateMissingErr = e.message
  }

  await pool.end()
  return {
    constants: {
      defaultPrefix: apiKey.DEFAULT_PREFIX,
      plaintextBytes: apiKey.PLAINTEXT_BYTES,
      maskedTailLength: apiKey.MASKED_TAIL_LENGTH,
      resource: apiKey.resource,
    },
    masks,
    comparisons,
    created: {
      prefixMatch: /^sk_live_[\w-]{43}$/.test(created.plaintext),
      maskedPrefix: created.apiKey.masked.startsWith('sk_live_…'),
      maskedLen: created.apiKey.masked.length,
      user_id: created.apiKey.user_id,
      name: created.apiKey.name,
      scopes: created.apiKey.scopes,
      expires_at: created.apiKey.expires_at?.toISOString() ?? null,
      revoked_at: created.apiKey.revoked_at,
      last_used_at: created.apiKey.last_used_at,
      version: created.apiKey.version,
    },
    verify: {
      validIdMatches: verifiedValid?.id === created.apiKey.id,
      expired: verifiedExpired,
      missing: verifiedMissing,
      nonString: verifiedNonString,
      lastUsedRecorded: afterUse?.last_used_at instanceof Date,
    },
    rotate: {
      oldRevoked: verifiedOldAfterRotate === null,
      newPrefixMatch: /^sk_[\w-]{43}$/.test(rotated.plaintext),
      inheritedUser: rotated.apiKey.user_id,
      inheritedName: rotated.apiKey.name,
      inheritedScopes: rotated.apiKey.scopes,
      inheritedExpires: rotated.apiKey.expires_at?.toISOString() ?? null,
      verifiedNew: verifiedRotated?.id === rotated.apiKey.id,
      revokedAfter: verifiedAfterRevoke === null,
      rotateMissingErr,
    },
  }
}

async function runAiConversation() {
  const pool = sqlite.createPool({ path: ':memory:' })
  db.setPool(pool)
  db.setStore(sqlite.createStore(pool))
  await db.query(
    "CREATE TABLE projects (id TEXT PRIMARY KEY, userId TEXT NOT NULL, updatedAt TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))",
  )
  await db.query(
    "CREATE TABLE conversations (id TEXT PRIMARY KEY, projectId TEXT NOT NULL, messages JSONB NOT NULL DEFAULT '[]', aiContext JSONB NOT NULL DEFAULT '{}', createdAt TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), updatedAt TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))",
  )
  await db.query("INSERT INTO projects (id, userId) VALUES ('proj-1', 'alice')")

  const ownerLocals = { session: { userId: 'alice' } }
  const otherLocals = { session: { userId: 'bob' } }
  const p = { projectId: 'proj-1' }

  const unauthHistory = await callHandler(aiConv.history, { params: p }, {})
  const otherHistory = await callHandler(aiConv.history, { params: p }, otherLocals)
  const missingProj = await callHandler(
    aiConv.history,
    { params: { projectId: 'nope' } },
    ownerLocals,
  )
  const emptyHistory = await callHandler(aiConv.history, { params: p }, ownerLocals)
  const emptyRead = await callHandler(aiConv.read, { params: p }, ownerLocals)
  const emptyUpdate = await callHandler(
    aiConv.update,
    { params: p, body: { aiContext: {} } },
    ownerLocals,
  )

  const badMsgs = []
  for (const body of [
    {},
    { message: '' },
    { message: 'hi', model: 123 },
    { message: 'hi', attachments: 'nope' },
    { message: 'hi', attachments: [{ mediaType: 'image/png' }] },
  ]) {
    const r = await callHandler(aiConv.chat, { params: p, body }, ownerLocals)
    badMsgs.push({ status: r.status, data: r.data })
  }

  unbondAll('ai')
  unbond('ai')
  const chatNoProvider = await callHandler(
    aiConv.chat,
    { params: p, body: { message: 'hello' } },
    ownerLocals,
  )
  const afterFirstHistory = await callHandler(aiConv.history, { params: p }, ownerLocals)
  const updateBadCtx = []
  for (const body of [{ aiContext: null }, { aiContext: [] }, { aiContext: 'bad' }]) {
    const r = await callHandler(aiConv.update, { params: p, body }, ownerLocals)
    updateBadCtx.push({ status: r.status, data: r.data })
  }
  const updateOk = await callHandler(
    aiConv.update,
    { params: p, body: { aiContext: { system: 'Be brief', model: 'gpt-5' } } },
    ownerLocals,
  )
  const readAfterUpdate = await callHandler(aiConv.read, { params: p }, ownerLocals)

  let capturedParams = null
  ai.setProvider({
    name: 'mock-ai',
    async *chat(params) {
      capturedParams = params
      yield { type: 'text', content: 'Hi ' }
      yield { type: 'text', content: 'there!' }
      yield { type: 'tool_use', id: 'tc-1', name: 'search', input: { q: 'docs' } }
      yield { type: 'usage', usage: { inputTokens: 12, outputTokens: 8 } }
    },
  })
  const chatWithProvider = await callHandler(
    aiConv.chat,
    {
      params: p,
      body: {
        message: 'check files',
        model: 'gpt-5',
        attachments: [
          { mediaType: 'image/png', data: 'abc' },
          { mediaType: 'application/pdf', data: 'def', filename: 'a.pdf' },
          { mediaType: 'audio/mp3', data: 'ghi' },
          { mediaType: 'video/mp4', data: 'jkl' },
          { mediaType: 'text/plain', data: 'mno', filename: 'note.txt' },
        ],
      },
    },
    ownerLocals,
  )
  const historyAfterAi = await callHandler(aiConv.history, { params: p }, ownerLocals)

  ai.setProvider({
    name: 'err-ai',
    async *chat() {
      throw new Error('boom')
    },
  })
  const chatErr = await callHandler(
    aiConv.chat,
    { params: p, body: { message: 'fail' } },
    ownerLocals,
  )
  unbond('ai')

  // Multi-conversation clear edge cases
  const clearBadUuid = await callHandler(
    aiConv.clear,
    { params: p, query: { conversationId: 'not-a-uuid' } },
    ownerLocals,
  )
  const secondConv = await db.create('conversations', {
    projectId: 'proj-1',
    messages: JSON.stringify([]),
    aiContext: JSON.stringify({}),
  })
  const clearAmbiguous = await callHandler(aiConv.clear, { params: p }, ownerLocals)
  const clearById = await callHandler(
    aiConv.clear,
    { params: p, query: { conversationId: secondConv.data.id } },
    ownerLocals,
  )
  const clearSingle = await callHandler(aiConv.clear, { params: p }, ownerLocals)
  const clearEmpty = await callHandler(aiConv.clear, { params: p }, ownerLocals)

  const stripSseIds = (chunks) =>
    chunks.map((c) => {
      const parsed = JSON.parse(c.replace(/^data: /, '').trim())
      if (parsed.type === 'conversation') parsed.id = '<UUID>'
      return parsed
    })
  const stripMsgs = (msgs) => msgs.map(({ timestamp: _ts, ...rest }) => rest)

  await pool.end()
  return {
    routes: aiConv.routes,
    auth: {
      unauthHistory: { status: unauthHistory.status, data: unauthHistory.data },
      otherHistory: { status: otherHistory.status, data: otherHistory.data },
      missingProj: { status: missingProj.status, data: missingProj.data },
    },
    empty: {
      history: { status: emptyHistory.status, data: emptyHistory.data },
      read: { status: emptyRead.status, data: emptyRead.data },
      update: { status: emptyUpdate.status, data: emptyUpdate.data },
    },
    badMsgs,
    chatNoProvider: {
      status: chatNoProvider.status,
      headers: chatNoProvider.headers,
      events: stripSseIds(chatNoProvider.chunks),
    },
    afterFirstMessages: stripMsgs(afterFirstHistory.data.messages),
    updateBadCtx,
    updateOkAiContext: updateOk.data.aiContext,
    readAiContext: readAfterUpdate.data.aiContext,
    chatWithProvider: {
      status: chatWithProvider.status,
      headers: chatWithProvider.headers,
      events: stripSseIds(chatWithProvider.chunks),
      capturedParams,
      historyMessages: stripMsgs(historyAfterAi.data.messages),
    },
    chatErrEvents: stripSseIds(chatErr.chunks),
    clear: {
      badUuid: clearBadUuid.status,
      ambiguous: { status: clearAmbiguous.status, data: clearAmbiguous.data },
      byId: clearById.status,
      single: clearSingle.status,
      empty: clearEmpty.status,
    },
  }
}

async function runNotification() {
  const pool = sqlite.createPool({ path: ':memory:' })
  db.setPool(pool)
  db.setStore(sqlite.createStore(pool))
  await db.query(
    'CREATE TABLE notifications (id TEXT PRIMARY KEY,user_id TEXT,type TEXT,title TEXT NOT NULL,body TEXT,read BOOLEAN,data JSONB,channels JSONB,created_at TEXT)',
  )
  await db.query(
    'CREATE TABLE notification_preferences (id TEXT PRIMARY KEY,user_id TEXT UNIQUE,email BOOLEAN,push BOOLEAN,sms BOOLEAN,channels JSONB)',
  )
  const provider = createNcProvider()
  nc.setProvider(provider)

  const unauth = []
  for (const h of [
    notification.list,
    notification.unreadCount,
    notification.markReadHandler,
    notification.markAllReadHandler,
    notification.del,
    notification.getPreferencesHandler,
    notification.updatePreferencesHandler,
  ]) {
    const r = await callHandler(h, { params: { id: 'x' } }, {})
    unauth.push({ status: r.status, data: r.data })
  }

  const n1 = await provider.send('alice', {
    title: 'Hello',
    body: 'one',
    type: 'comment',
    data: { n: 1 },
  })
  const n2 = await provider.send('alice', {
    title: 'Alert',
    body: 'two',
    type: 'system',
    data: { n: 2 },
  })
  await provider.send('bob', { title: 'Bob', body: 'three', type: 'comment' })
  await db.query('UPDATE notifications SET created_at = $1 WHERE id = $2', [
    '2026-01-01T00:00:01.000Z',
    n1.id,
  ])
  await db.query('UPDATE notifications SET created_at = $1 WHERE id = $2', [
    '2026-01-01T00:00:02.000Z',
    n2.id,
  ])

  const alice = { session: { userId: 'alice' } }
  const bob = { session: { userId: 'bob' } }
  const normList = (res) => ({
    status: res.status,
    total: res.data.total,
    limit: res.data.limit,
    offset: res.data.offset,
    items: res.data.items.map(({ id: _id, createdAt: _ts, ...rest }) => rest),
  })

  const listAll = normList(
    await callHandler(notification.list, { query: { limit: '501', offset: '-1' } }, alice),
  )
  const listFiltered = normList(
    await callHandler(
      notification.list,
      { query: { type: 'comment', read: 'false', limit: 'abc' } },
      alice,
    ),
  )
  const unread1 = await callHandler(notification.unreadCount, {}, alice)
  const bobIdorRead = await callHandler(
    notification.markReadHandler,
    { params: { id: n1.id } },
    bob,
  )
  const aliceRead = await callHandler(
    notification.markReadHandler,
    { params: { id: n1.id } },
    alice,
  )
  const unread2 = await callHandler(notification.unreadCount, {}, alice)
  const listReadTrue = normList(
    await callHandler(notification.list, { query: { read: 'true' } }, alice),
  )
  const markAll = await callHandler(notification.markAllReadHandler, {}, alice)
  const unreadAliceAfterAll = await callHandler(notification.unreadCount, {}, alice)
  const unreadBobAfterAll = await callHandler(notification.unreadCount, {}, bob)
  const bobIdorDel = await callHandler(notification.del, { params: { id: n2.id } }, bob)
  const aliceDel = await callHandler(notification.del, { params: { id: n2.id } }, alice)
  const aliceDelAgain = await callHandler(notification.del, { params: { id: n2.id } }, alice)

  const prefsDefault = await callHandler(notification.getPreferencesHandler, {}, alice)
  const prefsUpdate = await callHandler(
    notification.updatePreferencesHandler,
    { body: { email: false, sms: true, channels: { comment: false } } },
    alice,
  )
  const prefsAfter = await callHandler(notification.getPreferencesHandler, {}, alice)

  await pool.end()
  return {
    routes: notification.routes,
    unauth,
    listAll,
    listFiltered,
    unread1: unread1.data,
    bobIdorRead: { status: bobIdorRead.status, data: bobIdorRead.data },
    aliceReadStatus: aliceRead.status,
    unread2: unread2.data,
    listReadTrue,
    markAllStatus: markAll.status,
    unreadAliceAfterAll: unreadAliceAfterAll.data,
    unreadBobAfterAll: unreadBobAfterAll.data,
    bobIdorDel: { status: bobIdorDel.status, data: bobIdorDel.data },
    aliceDelStatus: aliceDel.status,
    aliceDelAgain: { status: aliceDelAgain.status, data: aliceDelAgain.data },
    prefsDefault: prefsDefault.data,
    prefsUpdateStatus: prefsUpdate.status,
    prefsAfter: prefsAfter.data,
  }
}

async function runActivityFeed() {
  const pool = sqlite.createPool({ path: ':memory:' })
  db.setPool(pool)
  db.setStore(sqlite.createStore(pool))
  await db.query(
    'CREATE TABLE activities (id TEXT PRIMARY KEY, actorId TEXT NOT NULL, action TEXT NOT NULL, resourceType TEXT NOT NULL, resourceId TEXT NOT NULL, metadata JSONB, createdAt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)',
  )
  await db.query(
    'CREATE TABLE activity_seen_status (userId TEXT PRIMARY KEY NOT NULL, lastSeenActivityId TEXT NOT NULL, updatedAt TEXT NOT NULL)',
  )

  const unauth = {}
  for (const [name, fn] of [
    ['log', activityFeed.log],
    ['feed', activityFeed.feed],
    ['unseen', activityFeed.unseen],
    ['seen', activityFeed.seen],
    ['timeline', activityFeed.timeline],
  ]) {
    const r = await callHandler(fn, { params: { resourceType: 'post', resourceId: '1' } }, {})
    unauth[name] = { status: r.status, data: r.data }
  }

  const alice = { session: { userId: 'alice' } }
  const validationErrors = {
    logEmpty: await callHandler(activityFeed.log, { body: {} }, alice),
    logBad: await callHandler(
      activityFeed.log,
      { body: { action: '', resourceType: 123, resourceId: 'a'.repeat(256), metadata: [] } },
      alice,
    ),
    seenEmpty: await callHandler(activityFeed.seen, { body: {} }, alice),
    seenBad: await callHandler(activityFeed.seen, { body: { upToId: '' } }, alice),
    timelineMissing: await callHandler(activityFeed.timeline, { params: {} }, alice),
  }

  const created1 = await callHandler(
    activityFeed.log,
    {
      body: {
        actorId: 'spoofed',
        action: 'created',
        resourceType: 'post',
        resourceId: 'p1',
        metadata: { title: 'First' },
      },
    },
    alice,
  )
  await db.query('UPDATE activities SET createdAt = $1 WHERE id = $2', [
    '2026-01-01T00:00:01.000Z',
    created1.data.id,
  ])

  const created2 = await callHandler(
    activityFeed.log,
    { body: { action: 'updated', resourceType: 'post', resourceId: 'p1' } },
    { session: { userId: 'bob' } },
  )
  await db.query('UPDATE activities SET createdAt = $1 WHERE id = $2', [
    '2026-01-01T00:00:02.000Z',
    created2.data.id,
  ])

  const created3 = await callHandler(
    activityFeed.log,
    {
      body: {
        action: 'created',
        resourceType: 'task',
        resourceId: 't1',
        metadata: { priority: 1 },
      },
    },
    alice,
  )
  await db.query('UPDATE activities SET createdAt = $1 WHERE id = $2', [
    '2026-01-01T00:00:03.000Z',
    created3.data.id,
  ])

  const stripAct = ({ id: _id, createdAt: _ts, ...rest }) => rest
  const normPage = (r) => ({
    status: r.status,
    total: r.data.total,
    limit: r.data.limit,
    offset: r.data.offset,
    data: r.data.data.map(stripAct),
  })

  const feedAll = normPage(await callHandler(activityFeed.feed, { query: { limit: '501' } }, alice))
  const feedFiltered = normPage(
    await callHandler(
      activityFeed.feed,
      { query: { resourceType: 'post', action: 'created' } },
      alice,
    ),
  )
  const feedPaged = normPage(
    await callHandler(activityFeed.feed, { query: { limit: '1', offset: '1' } }, alice),
  )
  const timelineRes = normPage(
    await callHandler(
      activityFeed.timeline,
      { params: { resourceType: 'post', resourceId: 'p1' } },
      alice,
    ),
  )

  const unseenInitial = await callHandler(activityFeed.unseen, {}, alice)
  const markSeen1 = await callHandler(
    activityFeed.seen,
    { body: { upToId: created1.data.id } },
    alice,
  )
  const unseenAfter1 = await callHandler(activityFeed.unseen, {}, alice)
  const markSeen3 = await callHandler(
    activityFeed.seen,
    { body: { upToId: created3.data.id } },
    alice,
  )
  const unseenAfter3 = await callHandler(activityFeed.unseen, {}, alice)
  await callHandler(activityFeed.seen, { body: { upToId: 'missing-id' } }, alice)
  const unseenFallback = await callHandler(activityFeed.unseen, {}, alice)

  await pool.end()
  return {
    routes: activityFeed.routes,
    unauth,
    validationErrors: Object.fromEntries(
      Object.entries(validationErrors).map(([k, v]) => [k, { status: v.status, data: v.data }]),
    ),
    created1: { status: created1.status, item: stripAct(created1.data) },
    feedAll,
    feedFiltered,
    feedPaged,
    timelineRes,
    unseenInitial: unseenInitial.data,
    markSeen1Status: markSeen1.status,
    unseenAfter1: unseenAfter1.data,
    markSeen3Status: markSeen3.status,
    unseenAfter3: unseenAfter3.data,
    unseenFallback: unseenFallback.data,
  }
}

async function runTrash() {
  const pool = sqlite.createPool({ path: ':memory:' })
  db.setPool(pool)
  db.setStore(sqlite.createStore(pool))
  await db.query(
    "CREATE TABLE trashedItems (id TEXT PRIMARY KEY, resourceType TEXT NOT NULL, resourceId TEXT NOT NULL, userId TEXT, snapshot JSONB NOT NULL, reason TEXT, trashedAt TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), expiresAt TEXT, restoredAt TEXT, restoredBy TEXT, purgedAt TEXT)",
  )
  trash.clearRestoreCallbacks()

  const adminChecks = [
    {},
    { session: { userId: 'u1' } },
    { session: { userId: 'u1', isAdmin: true } },
    { session: { userId: 'u1', role: 'admin' } },
    { session: { userId: 'u1', roles: ['admin'] } },
    { session: { userId: 'u1', permissions: ['admin'] } },
    { session: { userId: 'u1', permissions: ['trash:manage'] } },
    { session: { userId: 'u1', permissions: ['other'] } },
  ].map((locals) => trash.isTrashAdmin(makeRes(locals)))

  const alice = { session: { userId: 'alice' } }
  const bob = { session: { userId: 'bob' } }
  const admin = { session: { userId: 'admin', role: 'admin' }, trashAdmin: true }

  const unauthTrash = await callHandler(
    trash.trash,
    { params: { resourceType: 'doc', resourceId: '1' } },
    {},
  )
  const badValidation = [
    {},
    { snapshot: { a: 1 }, reason: 'x'.repeat(2001), ttlMs: -5 },
    { snapshot: 1, ttlMs: 1.5 },
    { snapshot: 1, ttlMs: 4000000000000 },
  ]
  const valResults = []
  for (const body of badValidation) {
    const r = await callHandler(
      trash.trash,
      { params: { resourceType: 'doc', resourceId: '1' }, body },
      alice,
    )
    valResults.push({ status: r.status, data: r.data })
  }

  const t1 = await callHandler(
    trash.trash,
    {
      params: { resourceType: 'doc', resourceId: 'd1' },
      body: { snapshot: { title: 'A' }, reason: 'cleanup', ttlMs: 60000 },
    },
    alice,
  )
  const t2 = await callHandler(
    trash.trash,
    { params: { resourceType: 'doc', resourceId: 'd2' }, body: { snapshot: { title: 'B' } } },
    alice,
  )
  const t3 = await callHandler(
    trash.trash,
    {
      params: { resourceType: 'note', resourceId: 'n1' },
      body: { snapshot: { body: 'Bob note' } },
    },
    bob,
  )

  const aliceListSpoof = await callHandler(trash.list, { query: { userId: 'bob' } }, alice)
  const adminListAll = await callHandler(trash.list, {}, admin)
  const adminListBob = await callHandler(trash.list, { query: { userId: 'bob' } }, admin)
  const aliceCount = await callHandler(trash.trashCount, { query: { userId: 'bob' } }, alice)
  const adminCount = await callHandler(trash.trashCount, {}, admin)

  const bobReadAlice = await callHandler(trash.read, { params: { trashId: t1.data.id } }, bob)
  const aliceReadOwn = await callHandler(trash.read, { params: { trashId: t1.data.id } }, alice)
  const adminReadAlice = await callHandler(trash.read, { params: { trashId: t1.data.id } }, admin)

  const restoreNoCb = await callHandler(trash.restore, { params: { trashId: t1.data.id } }, alice)
  trash.registerRestoreCallback('doc', async () => {
    throw new Error('restore fail')
  })
  const restoreCbErr = await callHandler(trash.restore, { params: { trashId: t1.data.id } }, alice)
  const stillActiveAfterErr = (await trash.getActiveTrashedItem('doc', 'd1')) !== null

  const restoredSnapshots = []
  trash.registerRestoreCallback('doc', async (snap) => {
    restoredSnapshots.push(snap)
  })
  const restoreOk = await callHandler(trash.restore, { params: { trashId: t1.data.id } }, alice)
  const restoreConflict = await callHandler(
    trash.restore,
    { params: { trashId: t1.data.id } },
    alice,
  )

  const bobPurgeAlice = await callHandler(trash.purge, { params: { trashId: t2.data.id } }, bob)
  const alicePurgeOk = await callHandler(trash.purge, { params: { trashId: t2.data.id } }, alice)
  const alicePurgeAgain = await callHandler(trash.purge, { params: { trashId: t2.data.id } }, alice)
  const aliceListInactive = await callHandler(
    trash.list,
    { query: { includeInactive: 'true' } },
    alice,
  )

  // Service-level purgeExpired, purgeItemHard, deleteTrashForResource
  const expItem = await trash.trashItem({
    resourceType: 'temp',
    resourceId: 'x1',
    userId: 'alice',
    snapshot: { x: 1 },
    ttlMs: 1000,
  })
  const purgedExpiredCount = await trash.purgeExpired(new Date(Date.now() + 5000))
  const hardDeleted = await trash.purgeItemHard(expItem.id)
  const hardDeletedAgain = await trash.purgeItemHard(expItem.id)
  const deletedForRes = await trash.deleteTrashForResource('note', 'n1')

  trash.clearRestoreCallbacks()
  await pool.end()
  return {
    routes: trash.routes,
    constants: {
      action: trash.TRASH_PERMISSION_ACTION,
      resource: trash.TRASH_PERMISSION_RESOURCE,
      permission: trash.TRASH_ADMIN_PERMISSION,
    },
    adminChecks,
    unauthTrash: { status: unauthTrash.status, data: unauthTrash.data },
    valResults,
    created: {
      t1Status: t1.status,
      t1HasExpires: typeof t1.data.expiresAt === 'string',
      t1Snapshot: t1.data.snapshot,
      t1Reason: t1.data.reason,
    },
    scoping: {
      aliceListTotal: aliceListSpoof.data.total,
      adminListAllTotal: adminListAll.data.total,
      adminListBobTotal: adminListBob.data.total,
      aliceCount: aliceCount.data,
      adminCount: adminCount.data,
      bobReadAlice: { status: bobReadAlice.status, data: bobReadAlice.data },
      aliceReadOwnStatus: aliceReadOwn.status,
      adminReadAliceStatus: adminReadAlice.status,
    },
    restore: {
      noCb: { status: restoreNoCb.status, data: restoreNoCb.data },
      cbErr: { status: restoreCbErr.status, data: restoreCbErr.data },
      stillActiveAfterErr,
      okStatus: restoreOk.status,
      okRestoredBy: restoreOk.data.restoredBy,
      okHasRestoredAt: typeof restoreOk.data.restoredAt === 'string',
      restoredSnapshots,
      conflict: { status: restoreConflict.status, data: restoreConflict.data },
    },
    purge: {
      bobPurgeAlice: { status: bobPurgeAlice.status, data: bobPurgeAlice.data },
      alicePurgeOkStatus: alicePurgeOk.status,
      alicePurgeHasPurgedAt: typeof alicePurgeOk.data.purgedAt === 'string',
      alicePurgeAgain: { status: alicePurgeAgain.status, data: alicePurgeAgain.data },
      aliceInactiveTotal: aliceListInactive.data.total,
      purgedExpiredCount,
      hardDeleted,
      hardDeletedAgain,
      deletedForRes,
    },
  }
}

async function runVersionHistory() {
  const pool = sqlite.createPool({ path: ':memory:' })
  db.setPool(pool)
  db.setStore(sqlite.createStore(pool))
  await db.query(
    "CREATE TABLE versions (id TEXT PRIMARY KEY, resourceType TEXT NOT NULL, resourceId TEXT NOT NULL, version INTEGER NOT NULL, userId TEXT, snapshot JSONB NOT NULL, changes JSONB, reason TEXT, createdAt TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), UNIQUE (resourceType, resourceId, version))",
  )
  versionHistory.clearOwnershipResolvers()

  const diffCases = {
    nullToObj: versionHistory.diffSnapshots(null, { a: 1, b: 'x' }),
    nullToPrim: versionHistory.diffSnapshots(null, 42),
    primSame: versionHistory.diffSnapshots('a', 'a'),
    primDiff: versionHistory.diffSnapshots('a', 'b'),
    objToArr: versionHistory.diffSnapshots({ a: 1 }, [1, 2]),
    objDiff: versionHistory.diffSnapshots(
      { same: [1, { k: true }], mod: 1, removed: 'old', nulled: null },
      { same: [1, { k: true }], mod: 2, added: 'new', nulled: 'val' },
    ),
  }

  const adminChecks = [
    {},
    { session: { userId: 'u1' } },
    { session: { userId: 'u1', isAdmin: true } },
    { session: { userId: 'u1', permissions: ['versionHistory:manage'] } },
  ].map((locals) => versionHistory.isVersionHistoryAdmin(makeRes(locals)))

  const alice = { session: { userId: 'alice' } }
  const bob = { session: { userId: 'bob' } }
  const admin = { session: { userId: 'admin', role: 'admin' }, versionHistoryAdmin: true }
  const doc1 = { resourceType: 'doc', resourceId: 'd1' }
  const doc2 = { resourceType: 'doc', resourceId: 'd2' }

  const unauthCreate = await callHandler(
    versionHistory.create,
    { params: doc1, body: { snapshot: {} } },
    {},
  )
  const failClosedNoResolver = await callHandler(
    versionHistory.create,
    { params: doc1, body: { snapshot: { title: 'V1' } } },
    alice,
  )

  versionHistory.registerOwnershipResolver('doc', ({ resourceId, userId }) => {
    if (resourceId === 'd1') return userId === 'alice'
    if (resourceId === 'd2') return userId === 'bob'
    return false
  })

  const bobDenied = await callHandler(
    versionHistory.create,
    { params: doc1, body: { snapshot: { title: 'Nope' } } },
    bob,
  )
  const valBadCreate = await callHandler(versionHistory.create, { params: doc1, body: {} }, alice)
  const valBadReason = await callHandler(
    versionHistory.create,
    { params: doc1, body: { snapshot: {}, reason: 123 } },
    alice,
  )

  const v1 = await callHandler(
    versionHistory.create,
    { params: doc1, body: { snapshot: { title: 'V1', body: 'Hello' }, reason: 'init' } },
    alice,
  )
  const v2 = await callHandler(
    versionHistory.create,
    {
      params: doc1,
      body: { snapshot: { title: 'V2', body: 'Hello', tag: 'draft' }, reason: 'edit' },
    },
    alice,
  )
  const vOther = await callHandler(
    versionHistory.create,
    { params: doc2, body: { snapshot: { title: 'Bob doc' } } },
    bob,
  )

  const listRes = await callHandler(versionHistory.list, { params: doc1 }, alice)
  const countRes = await callHandler(versionHistory.versionCount, { params: doc1 }, alice)
  const badNum = await callHandler(
    versionHistory.readByNumber,
    { params: { ...doc1, version: '0' } },
    alice,
  )
  const missingNum = await callHandler(
    versionHistory.readByNumber,
    { params: { ...doc1, version: '9' } },
    alice,
  )
  const num2 = await callHandler(
    versionHistory.readByNumber,
    { params: { ...doc1, version: '2' } },
    alice,
  )

  const bobReadV1 = await callHandler(
    versionHistory.read,
    { params: { versionId: v1.data.id } },
    bob,
  )
  const adminReadV1 = await callHandler(
    versionHistory.read,
    { params: { versionId: v1.data.id } },
    admin,
  )

  const diffForward = await callHandler(
    versionHistory.diff,
    { params: { fromVersionId: v1.data.id, toVersionId: v2.data.id } },
    alice,
  )
  const diffReversed = await callHandler(
    versionHistory.diff,
    { params: { fromVersionId: v2.data.id, toVersionId: v1.data.id } },
    alice,
  )
  const diffCross = await callHandler(
    versionHistory.diff,
    { params: { fromVersionId: v1.data.id, toVersionId: vOther.data.id } },
    alice,
  )
  const diffUnauth = await callHandler(
    versionHistory.diff,
    { params: { fromVersionId: v1.data.id, toVersionId: v2.data.id } },
    bob,
  )

  const restoreBad = await callHandler(
    versionHistory.restore,
    { params: { versionId: v1.data.id }, body: { reason: 42 } },
    alice,
  )
  const restoreDefault = await callHandler(
    versionHistory.restore,
    { params: { versionId: v1.data.id }, body: {} },
    alice,
  )
  const restoreCustom = await callHandler(
    versionHistory.restore,
    { params: { versionId: v2.data.id }, body: { reason: 'rollback' } },
    alice,
  )
  const deletedCount = await versionHistory.deleteVersionsForResource('doc', 'd2')

  const stripV = ({ id: _id, createdAt: _ts, ...rest }) => rest
  versionHistory.clearOwnershipResolvers()
  await pool.end()

  return {
    routes: versionHistory.routes,
    constants: {
      action: versionHistory.VERSION_HISTORY_PERMISSION_ACTION,
      resource: versionHistory.VERSION_HISTORY_PERMISSION_RESOURCE,
      permission: versionHistory.VERSION_HISTORY_ADMIN_PERMISSION,
    },
    diffCases,
    adminChecks,
    unauthCreate: { status: unauthCreate.status, data: unauthCreate.data },
    failClosedNoResolver: { status: failClosedNoResolver.status, data: failClosedNoResolver.data },
    bobDenied: { status: bobDenied.status, data: bobDenied.data },
    valBadCreate: { status: valBadCreate.status, data: valBadCreate.data },
    valBadReason: { status: valBadReason.status, data: valBadReason.data },
    v1: { status: v1.status, item: stripV(v1.data) },
    v2: { status: v2.status, item: stripV(v2.data) },
    list: { total: listRes.data.total, versions: listRes.data.data.map(stripV) },
    count: countRes.data,
    badNum: { status: badNum.status, data: badNum.data },
    missingNum: { status: missingNum.status, data: missingNum.data },
    num2: stripV(num2.data),
    bobReadV1: { status: bobReadV1.status, data: bobReadV1.data },
    adminReadV1Status: adminReadV1.status,
    diffForward: {
      fromVersion: diffForward.data.from.version,
      toVersion: diffForward.data.to.version,
      changes: diffForward.data.changes,
    },
    diffReversed: {
      fromVersion: diffReversed.data.from.version,
      toVersion: diffReversed.data.to.version,
      changes: diffReversed.data.changes,
    },
    diffCross: { status: diffCross.status, data: diffCross.data },
    diffUnauth: { status: diffUnauth.status, data: diffUnauth.data },
    restoreBad: { status: restoreBad.status, data: restoreBad.data },
    restoreDefault: { status: restoreDefault.status, item: stripV(restoreDefault.data) },
    restoreCustom: { status: restoreCustom.status, item: stripV(restoreCustom.data) },
    deletedCount,
  }
}

async function runShare() {
  const pool = sqlite.createPool({ path: ':memory:' })
  db.setPool(pool)
  db.setStore(sqlite.createStore(pool))
  await db.query(
    'CREATE TABLE "resource-shares" (id TEXT PRIMARY KEY, resourceType TEXT NOT NULL, resourceId TEXT NOT NULL, principalType TEXT NOT NULL, principalId TEXT NOT NULL, role TEXT NOT NULL, grantedBy TEXT, expiresAt TEXT, createdAt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updatedAt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE (resourceType, resourceId, principalType, principalId))',
  )
  await db.query(
    'CREATE TABLE "resource-share-links" (id TEXT PRIMARY KEY, resourceType TEXT NOT NULL, resourceId TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, role TEXT NOT NULL, createdBy TEXT, expiresAt TEXT, revokedAt TEXT, createdAt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updatedAt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)',
  )
  share.setShareAdminAuthorizer(null)

  const roleOps = {
    roles: share.SHARE_ROLES,
    compareViewerEditor: share.compareRoles('viewer', 'editor'),
    compareOwnerViewer: share.compareRoles('owner', 'viewer'),
    editorSatisfiesCommenter: share.roleSatisfies('editor', 'commenter'),
    viewerSatisfiesEditor: share.roleSatisfies('viewer', 'editor'),
    expiredNull: share.isExpired(null),
    expiredFuture: share.isExpired('2099-01-01T00:00:00.000Z'),
    expiredPast: share.isExpired('2000-01-01T00:00:00.000Z'),
    expiredInvalid: share.isExpired('not-a-date'),
  }

  const alice = { session: { userId: 'alice' } }
  const bob = { session: { userId: 'bob' } }
  const carol = { session: { userId: 'carol', teamIds: ['team-1'] } }
  const eve = { session: { userId: 'eve' } }
  const doc1 = { resourceType: 'doc', resourceId: 'd1' }

  const defaultDenyCreate = await callHandler(
    share.create,
    { body: { ...doc1, principalType: 'user', principalId: 'bob', role: 'viewer' } },
    alice,
  )
  const defaultDenyList = await callHandler(share.list, { params: doc1 }, alice)
  const unauthCreate = await callHandler(share.create, { body: {} }, {})
  const anonReadEmpty = await callHandler(share.read, { params: doc1 }, {})

  share.setShareAdminAuthorizer((_type, id, uid) => id === 'd1' && uid === 'alice')

  const valGrantBad = await callHandler(
    share.create,
    { body: { ...doc1, principalType: 'bot', principalId: 'x', role: 'super', expiresAt: 'bad' } },
    alice,
  )
  const valLinkBad = await callHandler(
    share.createLink,
    { body: { resourceType: '', resourceId: 'd1', role: 'admin' } },
    alice,
  )

  const gBob1 = await callHandler(
    share.create,
    { body: { ...doc1, principalType: 'user', principalId: 'bob', role: 'viewer' } },
    alice,
  )
  const gBob2 = await callHandler(
    share.create,
    { body: { ...doc1, principalType: 'user', principalId: 'bob', role: 'editor' } },
    alice,
  )
  await callHandler(
    share.create,
    { body: { ...doc1, principalType: 'team', principalId: 'team-1', role: 'commenter' } },
    alice,
  )
  await callHandler(
    share.create,
    { body: { ...doc1, principalType: 'public', principalId: '*', role: 'viewer' } },
    alice,
  )
  await callHandler(
    share.create,
    {
      body: {
        ...doc1,
        principalType: 'user',
        principalId: 'eve',
        role: 'owner',
        expiresAt: '2000-01-01T00:00:00.000Z',
      },
    },
    alice,
  )

  const listAll = await callHandler(share.list, { params: doc1 }, alice)
  const listTeamOnly = await callHandler(
    share.list,
    { params: doc1, query: { principalType: 'team' } },
    alice,
  )
  const listBobForbidden = await callHandler(share.list, { params: doc1 }, bob)

  const readAnon = await callHandler(share.read, { params: doc1 }, {})
  const readBob = await callHandler(share.read, { params: doc1 }, bob)
  const readCarol = await callHandler(share.read, { params: doc1 }, carol)
  const readEve = await callHandler(share.read, { params: doc1 }, eve)

  const updBad = await callHandler(
    share.update,
    { params: { id: gBob1.data.id }, body: { role: 'bad' } },
    alice,
  )
  const updForbidden = await callHandler(
    share.update,
    { params: { id: gBob1.data.id }, body: { role: 'owner' } },
    bob,
  )
  const updOk = await callHandler(
    share.update,
    {
      params: { id: gBob1.data.id },
      body: { role: 'owner', expiresAt: '2099-01-01T00:00:00.000Z' },
    },
    alice,
  )
  const updEmpty = await callHandler(
    share.update,
    { params: { id: gBob1.data.id }, body: {} },
    alice,
  )

  const userSharesBob = await share.listSharesForUser('bob')
  const userSharesEve = await share.listSharesForUser('eve')
  let requireRoleErr = null
  try {
    await share.requireRole('doc', 'd1', 'owner', 'carol', ['team-1'])
  } catch (e) {
    requireRoleErr = { message: e.message, code: e.code }
  }

  const delForbidden = await callHandler(share.del, { params: { id: gBob1.data.id } }, bob)
  const delOk = await callHandler(share.del, { params: { id: gBob1.data.id } }, alice)
  const delMissing = await callHandler(share.del, { params: { id: gBob1.data.id } }, alice)

  const link1 = await callHandler(share.createLink, { body: { ...doc1, role: 'commenter' } }, alice)
  const linkExpired = await callHandler(
    share.createLink,
    { body: { ...doc1, role: 'viewer', expiresAt: '2000-01-01T00:00:00.000Z' } },
    alice,
  )
  const linksList = await callHandler(share.listLinks, { params: doc1 }, alice)
  const resolveOk = await callHandler(share.resolveLink, { params: { slug: link1.data.slug } }, {})
  const resolveExpired = await callHandler(
    share.resolveLink,
    { params: { slug: linkExpired.data.slug } },
    {},
  )
  const resolveUnknown = await callHandler(
    share.resolveLink,
    { params: { slug: 'does-not-exist' } },
    {},
  )
  const revokeForbidden = await callHandler(
    share.revokeLink,
    { params: { id: link1.data.id } },
    bob,
  )
  const revokeOk = await callHandler(share.revokeLink, { params: { id: link1.data.id } }, alice)
  const resolveRevoked = await callHandler(
    share.resolveLink,
    { params: { slug: link1.data.slug } },
    {},
  )

  share.setShareAdminAuthorizer(null)
  await pool.end()

  return {
    routes: share.routes,
    roleOps,
    gates: {
      defaultDenyCreate: { status: defaultDenyCreate.status, data: defaultDenyCreate.data },
      defaultDenyList: { status: defaultDenyList.status, data: defaultDenyList.data },
      unauthCreate: { status: unauthCreate.status, data: unauthCreate.data },
      anonReadEmpty: {
        status: anonReadEmpty.status,
        data: anonReadEmpty.data,
        cache: anonReadEmpty.headers['Cache-Control'],
      },
      valGrantBad: { status: valGrantBad.status, data: valGrantBad.data },
      valLinkBad: { status: valLinkBad.status, data: valLinkBad.data },
    },
    grants: {
      upsertSameId: gBob1.data.id === gBob2.data.id,
      upsertRole: gBob2.data.role,
      createCache: gBob1.headers['Cache-Control'],
      listTotal: listAll.data.total,
      listTeamTotal: listTeamOnly.data.total,
      listBobForbidden: { status: listBobForbidden.status, data: listBobForbidden.data },
      roles: {
        anon: readAnon.data,
        bob: readBob.data,
        carol: readCarol.data,
        eve: readEve.data,
      },
      updBad: { status: updBad.status, data: updBad.data },
      updForbidden: { status: updForbidden.status, data: updForbidden.data },
      updOkRole: updOk.data.role,
      updEmptyRole: updEmpty.data.role,
      userSharesBobCount: userSharesBob.length,
      userSharesEveCount: userSharesEve.length,
      requireRoleErr,
      delForbidden: { status: delForbidden.status, data: delForbidden.data },
      delOkStatus: delOk.status,
      delMissing: { status: delMissing.status, data: delMissing.data },
    },
    links: {
      slugValid: /^[0-9a-f]{32}$/.test(link1.data.slug),
      linksCount: linksList.data.data.length,
      resolveOk: {
        status: resolveOk.status,
        role: resolveOk.data.role,
        cache: resolveOk.headers['Cache-Control'],
      },
      resolveExpired: { status: resolveExpired.status, data: resolveExpired.data },
      resolveUnknown: { status: resolveUnknown.status, data: resolveUnknown.data },
      revokeForbidden: { status: revokeForbidden.status, data: revokeForbidden.data },
      revokeOkRevoked: typeof revokeOk.data.revokedAt === 'string',
      resolveRevoked: { status: resolveRevoked.status, data: resolveRevoked.data },
    },
  }
}

const output = {
  aiModels: await runAiModels(),
  aiConversation: await runAiConversation(),
  apiKey: await runApiKey(),
  notification: await runNotification(),
  activityFeed: await runActivityFeed(),
  trash: await runTrash(),
  versionHistory: await runVersionHistory(),
  share: await runShare(),
}
console.log(JSON.stringify(output))
