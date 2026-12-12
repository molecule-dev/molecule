import { setClient } from '@molecule/api-http'
import * as calendarGoogle from '@molecule/api-calendar-google'
import * as calendarMicrosoft from '@molecule/api-calendar-microsoft'
import * as wearableFitbit from '@molecule/api-wearable-fitbit'
import * as wearableOura from '@molecule/api-wearable-oura'

const NOW_MS = 1_700_000_000_000
const realDateNow = Date.now

const capture = async (fn) => {
  try {
    const value = await fn()
    return { ok: true, value: value === undefined ? null : value }
  } catch (error) {
    return { ok: false, error: error.message }
  }
}

const makeHttpClient = (queue, calls) => {
  const respond =
    (method) =>
    async (...args) => {
      calls.push([method, ...args])
      const next = queue.shift()
      if (next?.httpError) {
        throw Object.assign(new Error(next.message || 'upstream error'), {
          response: next.httpError,
          ...(next.code ? { code: next.code } : {}),
        })
      }
      if (next?.throwError) {
        throw Object.assign(new Error(next.throwError), next.code ? { code: next.code } : {})
      }
      return { data: next }
    }
  return {
    get: respond('get'),
    post: respond('post'),
    patch: respond('patch'),
    delete: respond('delete'),
  }
}

const deterministicBytes = (size) => {
  const out = new Uint8Array(size)
  for (let i = 0; i < size; i += 1) out[i] = (i * 7 + 13) & 0xff
  return out
}

const makeCredStore = (initial = {}) => {
  const map = new Map(Object.entries(initial))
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
      return Object.fromEntries(map.entries())
    },
  }
}

const makeVerifierStore = () => {
  const map = new Map()
  return {
    async put(key, verifier) {
      map.set(key, verifier)
    },
    async take(key) {
      const value = map.get(key) ?? null
      map.delete(key)
      return value
    },
    snapshot() {
      return Object.fromEntries(map.entries())
    },
  }
}

// 1. Calendar Google
const runCalendarGoogle = async () => {
  Date.now = () => NOW_MS
  const providerOpts = {
    clientId: 'gcal-id',
    clientSecret: 'gcal-secret',
    apiBaseUrl: 'https://gcal.example.test/v3',
    tokenUrl: 'https://gcal-auth.example.test/token',
    timeoutMs: 4200,
  }
  const provider = calendarGoogle.createProvider(providerOpts)
  const creds = { accessToken: 'at-1', refreshToken: 'rt-1', expiresAt: NOW_MS + 60_000 }
  const expiredCreds = { accessToken: 'at-old', refreshToken: 'rt-1', expiresAt: NOW_MS - 1 }

  const freeSlots = {
    normal: calendarGoogle.computeFreeSlots(
      [
        { start: '2025-05-01T10:00:00Z', end: '2025-05-01T11:00:00Z' },
        { start: '2025-05-01T10:30:00Z', end: '2025-05-01T12:00:00Z' },
        { start: '2025-05-01T14:00:00Z', end: '2025-05-01T14:15:00Z' },
      ],
      '2025-05-01T09:00:00Z',
      '2025-05-01T16:00:00Z',
      30,
    ),
    invalid: calendarGoogle.computeFreeSlots([], 'bad', '2025-05-01T16:00:00Z', 30),
    zeroDuration: calendarGoogle.computeFreeSlots(
      [],
      '2025-05-01T09:00:00Z',
      '2025-05-01T16:00:00Z',
      0,
    ),
  }

  const cases = []
  const runOp = async (name, op, args, replies, customOpts = null) => {
    const calls = []
    setClient(makeHttpClient([...replies], calls))
    const target = customOpts ? calendarGoogle.createProvider(customOpts) : provider
    const outcome = await capture(() => target[op](...args))
    cases.push({ name, op, args, replies, customOpts, calls, outcome })
  }

  await runOp(
    'listCalendars',
    'listCalendars',
    [creds],
    [
      {
        items: [
          {
            id: 'primary',
            summary: 'Main',
            description: 'Work',
            timeZone: 'UTC',
            primary: true,
            accessRole: 'owner',
          },
          { id: 'team@example.com', summary: 'Team', primary: false },
        ],
      },
    ],
  )
  await runOp(
    'listEvents',
    'listEvents',
    [
      creds,
      'alice@example.com',
      { timeMin: '2025-05-01T00:00:00Z', timeMax: '2025-05-02T00:00:00Z', maxResults: 10 },
    ],
    [
      {
        items: [
          {
            id: 'e1',
            summary: 'Standup',
            description: 'Daily sync',
            location: 'Room A',
            start: { dateTime: '2025-05-01T09:00:00Z', timeZone: 'UTC' },
            end: { dateTime: '2025-05-01T09:30:00Z', timeZone: 'UTC' },
            attendees: [
              {
                email: 'bob@example.com',
                displayName: 'Bob',
                optional: true,
                responseStatus: 'accepted',
              },
              { displayName: 'NoEmail' },
            ],
            status: 'confirmed',
            hangoutLink: 'https://meet.example/1',
          },
          {
            id: 'e2',
            start: { date: '2025-05-01' },
            end: { date: '2025-05-02' },
            attendees: [],
          },
        ],
      },
    ],
  )
  await runOp(
    'createEvent',
    'createEvent',
    [
      creds,
      'primary',
      {
        summary: 'Lunch',
        description: 'Pizza',
        location: 'Cafe',
        start: '2025-05-01T12:00:00Z',
        end: '2025-05-01T13:00:00Z',
        timeZone: 'America/New_York',
        attendees: [{ email: 'carol@example.com', optional: false }],
        status: 'confirmed',
      },
    ],
    [
      {
        id: 'created-1',
        summary: 'Lunch',
        start: { dateTime: '2025-05-01T12:00:00Z', timeZone: 'America/New_York' },
        end: { dateTime: '2025-05-01T13:00:00Z', timeZone: 'America/New_York' },
      },
    ],
  )
  await runOp(
    'createAllDay',
    'createEvent',
    [
      creds,
      'primary',
      { summary: 'Offsite', start: '2025-05-03', end: '2025-05-04', allDay: true },
    ],
    [
      {
        id: 'allday-1',
        summary: 'Offsite',
        start: { date: '2025-05-03' },
        end: { date: '2025-05-04' },
      },
    ],
  )
  await runOp(
    'updateEvent',
    'updateEvent',
    [creds, 'primary', 'ev/1', { summary: 'Updated', location: 'Room B' }],
    [
      {
        id: 'ev/1',
        summary: 'Updated',
        location: 'Room B',
        start: { dateTime: '2025-05-01T12:00:00Z' },
        end: { dateTime: '2025-05-01T13:00:00Z' },
      },
    ],
  )
  await runOp('deleteEvent', 'deleteEvent', [creds, 'primary', 'ev/1'], [null])
  await runOp(
    'findFreeSlots',
    'findFreeSlots',
    [
      creds,
      ['alice@example.com', 'bob@example.com'],
      {
        timeMin: '2025-05-01T09:00:00Z',
        timeMax: '2025-05-01T12:00:00Z',
        durationMinutes: 60,
        timeZone: 'UTC',
      },
    ],
    [
      {
        calendars: {
          'alice@example.com': {
            busy: [{ start: '2025-05-01T10:00:00Z', end: '2025-05-01T11:00:00Z' }],
          },
          'bob@example.com': { busy: [] },
        },
      },
    ],
  )
  await runOp(
    'proactiveRefresh',
    'listCalendars',
    [expiredCreds],
    [
      { access_token: 'at-fresh', expires_in: 3600 },
      { items: [{ id: 'primary', summary: 'Refreshed' }] },
    ],
  )
  await runOp(
    'retry401',
    'listCalendars',
    [creds],
    [
      { httpError: { status: 401 }, message: 'expired at-1' },
      { access_token: 'at-retried', expires_in: 1800 },
      { items: [{ id: 'primary', summary: 'After401' }] },
    ],
  )
  await runOp(
    'non401Error',
    'listCalendars',
    [creds],
    [{ httpError: { status: 503 }, code: 'ECONNRESET', message: 'secret leak at-1' }],
  )
  await runOp('emptyRefreshTokenResp', 'listCalendars', [expiredCreds], [{ access_token: '' }])
  delete process.env.OAUTH_GOOGLE_CLIENT_ID
  delete process.env.OAUTH_GOOGLE_CLIENT_SECRET
  await runOp(
    'missingClientIdOnRetry',
    'listCalendars',
    [creds],
    [{ httpError: { status: 401 } }],
    { apiBaseUrl: providerOpts.apiBaseUrl, tokenUrl: providerOpts.tokenUrl, timeoutMs: 4200 },
  )

  Date.now = realDateNow
  return { nowMs: NOW_MS, providerOpts, freeSlots, cases }
}

// 2. Calendar Microsoft
const runCalendarMicrosoft = async () => {
  Date.now = () => NOW_MS
  const providerOpts = {
    clientId: 'mscal-id',
    clientSecret: 'mscal-secret',
    apiBaseUrl: 'https://graph.example.test/v1.0',
    tokenUrl: 'https://ms-auth.example.test/token',
    scope: 'Calendars.ReadWrite offline_access',
    timeoutMs: 4300,
  }
  const provider = calendarMicrosoft.createProvider(providerOpts)
  const creds = { accessToken: 'ms-at-1', refreshToken: 'ms-rt-1', expiresAt: NOW_MS + 60_000 }
  const expiredCreds = { accessToken: 'ms-at-old', refreshToken: 'ms-rt-1', expiresAt: NOW_MS - 1 }

  const cases = []
  const runOp = async (name, op, args, replies, customOpts = null) => {
    const calls = []
    setClient(makeHttpClient([...replies], calls))
    const target = customOpts ? calendarMicrosoft.createProvider(customOpts) : provider
    const outcome = await capture(() => target[op](...args))
    cases.push({ name, op, args, replies, customOpts, calls, outcome })
  }

  await runOp(
    'listCalendars',
    'listCalendars',
    [creds],
    [
      {
        value: [
          { id: 'c1', name: 'Calendar', isDefaultCalendar: true, canEdit: true },
          { id: 'c2', description: 'Shared', isDefaultCalendar: false, canEdit: false },
        ],
      },
    ],
  )
  await runOp(
    'listEvents',
    'listEvents',
    [
      creds,
      'cal/1',
      {
        timeMin: '2025-05-01T00:00:00Z',
        timeMax: '2025-05-02T00:00:00Z',
        maxResults: 5,
        orderBy: 'updated',
      },
    ],
    [
      {
        value: [
          {
            id: 'me1',
            subject: 'Review',
            body: { contentType: 'text', content: 'Full notes' },
            bodyPreview: 'Preview',
            location: { displayName: 'Teams' },
            start: { dateTime: '2025-05-01T09:00:00', timeZone: 'UTC' },
            end: { dateTime: '2025-05-01T10:00:00', timeZone: 'UTC' },
            isAllDay: false,
            showAs: 'busy',
            attendees: [
              {
                type: 'optional',
                emailAddress: { address: 'bob@example.com', name: 'Bob' },
                status: { response: 'accepted' },
              },
              { type: 'required', emailAddress: {} },
            ],
            onlineMeeting: { joinUrl: 'https://teams.example/j1' },
          },
          {
            id: 'me2',
            bodyPreview: 'Fallback preview',
            start: { dateTime: '2025-05-02T00:00:00.0000000', timeZone: 'UTC' },
            end: { dateTime: '2025-05-03T00:00:00.0000000', timeZone: 'UTC' },
            isAllDay: true,
            showAs: 'workingElsewhere',
            attendees: [],
            onlineMeetingUrl: 'https://teams.example/legacy',
          },
        ],
      },
    ],
  )
  await runOp(
    'createEvent',
    'createEvent',
    [
      creds,
      'cal/1',
      {
        summary: 'Kickoff',
        description: 'Agenda',
        location: 'HQ',
        start: '2025-05-01T14:00:00',
        end: '2025-05-01T15:00:00',
        timeZone: 'America/Chicago',
        allDay: false,
        attendees: [
          { email: 'a@example.com', displayName: 'Alice', optional: true },
          { email: 'b@example.com' },
        ],
      },
    ],
    [
      {
        id: 'created-ms-1',
        subject: 'Kickoff',
        start: { dateTime: '2025-05-01T14:00:00', timeZone: 'America/Chicago' },
        end: { dateTime: '2025-05-01T15:00:00', timeZone: 'America/Chicago' },
        showAs: 'oof',
      },
    ],
  )
  await runOp(
    'updateEvent',
    'updateEvent',
    [
      creds,
      'cal/1',
      'ev/2',
      { summary: 'Moved', start: '2025-05-04', end: '2025-05-05', allDay: true },
    ],
    [
      {
        id: 'ev/2',
        subject: 'Moved',
        start: { dateTime: '2025-05-04T00:00:00', timeZone: 'UTC' },
        end: { dateTime: '2025-05-05T00:00:00', timeZone: 'UTC' },
        isAllDay: true,
        showAs: 'tentative',
      },
    ],
  )
  await runOp('deleteEvent', 'deleteEvent', [creds, 'cal/1', 'ev/2'], [null])
  await runOp(
    'findFreeSlots',
    'findFreeSlots',
    [
      creds,
      ['alice@contoso.com', 'bob@contoso.com'],
      { timeMin: '2025-05-01T09:00:00Z', timeMax: '2025-05-01T12:00:00Z', durationMinutes: 60 },
    ],
    [
      {
        value: [
          {
            scheduleId: 'alice@contoso.com',
            scheduleItems: [
              {
                status: 'free',
                start: { dateTime: '2025-05-01T09:00:00', timeZone: 'UTC' },
                end: { dateTime: '2025-05-01T10:00:00', timeZone: 'UTC' },
              },
              {
                status: 'busy',
                start: { dateTime: '2025-05-01T10:00:00', timeZone: 'UTC' },
                end: { dateTime: '2025-05-01T11:00:00', timeZone: 'UTC' },
              },
            ],
          },
          { scheduleId: 'bob@contoso.com', scheduleItems: [] },
        ],
      },
    ],
  )
  await runOp(
    'proactiveRefreshRotatesRefreshToken',
    'listCalendars',
    [expiredCreds],
    [
      { access_token: 'ms-at-fresh', refresh_token: 'ms-rt-rotated', expires_in: 3600 },
      { value: [{ id: 'c1', name: 'Rotated' }] },
    ],
  )
  await runOp(
    'retry401',
    'listCalendars',
    [creds],
    [{ httpError: { status: 401 } }, { access_token: 'ms-at-2', expires_in: 1200 }, { value: [] }],
  )
  await runOp(
    'errorSanitized',
    'deleteEvent',
    [creds, 'cal/1', 'ev/2'],
    [{ httpError: { status: 500 }, code: 'ETIMEDOUT', message: 'token ms-at-1' }],
  )

  Date.now = realDateNow
  return { nowMs: NOW_MS, providerOpts, cases }
}

// 3. Wearable Fitbit
const runWearableFitbit = async () => {
  const baseOpts = {
    clientId: 'fb-client',
    clientSecret: 'fb-secret',
    redirectUri: 'https://app.example/auth/fitbit/cb',
    apiBaseUrl: 'https://fitbit.example.test/1',
    authorizeUrl: 'https://fitbit.example.test/oauth2/authorize',
    tokenUrl: 'https://fitbit.example.test/oauth2/token',
    revokeUrl: 'https://fitbit.example.test/oauth2/revoke',
    timeoutMs: 4400,
  }
  const initErrors = {
    missingRedirect: await capture(() =>
      wearableFitbit.createProvider({ redirectUri: '', credentialsStore: makeCredStore() }),
    ),
    missingStore: await capture(() =>
      wearableFitbit.createProvider({ redirectUri: baseOpts.redirectUri, credentialsStore: null }),
    ),
  }

  const mappers = {
    stages: ['wake', 'awake', 'light', 'deep', 'rem', 'restless', 'asleep', 'other'].map((s) =>
      wearableFitbit.mapSleepStage(s),
    ),
    base64Url: wearableFitbit.base64UrlEncode(deterministicBytes(16)),
    sha256: await wearableFitbit.sha256Base64Url('test-verifier'),
  }

  const cases = []
  const runScenario = async (name, fn, replies, initialCreds = {}, extraOpts = {}) => {
    const calls = []
    setClient(makeHttpClient([...replies], calls))
    const credentialsStore = makeCredStore(initialCreds)
    const codeVerifierStore = extraOpts.noVerifierStore ? undefined : makeVerifierStore()
    const prov = wearableFitbit.createProvider({
      ...baseOpts,
      ...extraOpts,
      credentialsStore,
      codeVerifierStore,
      randomBytes: deterministicBytes,
      now: () => NOW_MS,
    })
    const outcome = await capture(() => fn(prov, { credentialsStore, codeVerifierStore }))
    cases.push({
      name,
      replies,
      initialCreds,
      extraOpts,
      calls,
      outcome,
      storedCreds: credentialsStore.snapshot(),
      storedVerifiers: codeVerifierStore ? codeVerifierStore.snapshot() : null,
    })
  }

  await runScenario(
    'startAuthorizeAndConnect',
    async (prov, { codeVerifierStore }) => {
      const started = await prov.startAuthorize()
      const verifier = await codeVerifierStore.take(started.state)
      await codeVerifierStore.put('auth-code-1', verifier)
      const conn = await prov.connect('u1', 'auth-code-1')
      return { started, conn }
    },
    [
      {
        access_token: 'fb-at-1',
        refresh_token: 'fb-rt-1',
        expires_in: 3600,
        scope: 'activity sleep',
        user_id: 'FB123',
      },
    ],
  )
  await runScenario(
    'publicClientConnectWithVerifier',
    (prov) => prov.connectWithVerifier('u1', 'code-pub', 'ver-pub'),
    [{ access_token: 'fb-at-pub', refresh_token: 'fb-rt-pub', expires_in: 1800, user_id: 'FBPUB' }],
    {},
    { clientSecret: '' },
  )
  await runScenario('connectMissingVerifier', (prov) => prov.connect('u1', 'unknown-code'), [])
  await runScenario(
    'startAuthorizeNoStore',
    (prov) => prov.startAuthorize(),
    [],
    {},
    { noVerifierStore: true },
  )

  const validConn = {
    'fitbit:u1': {
      userId: 'u1',
      providerAccountId: 'FB123',
      accessToken: 'fb-at-1',
      refreshToken: 'fb-rt-1',
      expiresAt: NOW_MS + 60_000,
      scopes: ['activity'],
      connectedAt: NOW_MS - 10_000,
    },
  }
  const expiredConn = {
    'fitbit:u1': { ...validConn['fitbit:u1'], expiresAt: NOW_MS - 1 },
  }

  await runScenario(
    'getDailyActivity',
    (prov) => prov.getDailyActivity('u1', '2025-05-01'),
    [
      {
        summary: {
          steps: 8500,
          distances: [
            { activity: 'total', distance: 6.5 },
            { activity: 'tracker', distance: 6.2 },
          ],
          caloriesOut: 2300,
          fairlyActiveMinutes: 20,
          veryActiveMinutes: 15,
          lightlyActiveMinutes: 45,
          floors: 10,
          elevation: 30.5,
          restingHeartRate: 58,
        },
      },
    ],
    validConn,
  )
  await runScenario(
    'getDailySleep',
    (prov) => prov.getDailySleep('u1', '2025-05-01'),
    [
      {
        sleep: [
          {
            logId: 2,
            dateOfSleep: '2025-05-01',
            startTime: '2025-05-01T14:00:00Z',
            endTime: '2025-05-01T14:30:00Z',
            duration: 1_800_000,
            efficiency: 90,
            isMainSleep: false,
          },
          {
            logId: 1,
            dateOfSleep: '2025-05-01',
            startTime: '2025-05-01T00:00:00Z',
            endTime: '2025-05-01T07:00:00Z',
            duration: 25_200_000,
            efficiency: 92,
            isMainSleep: true,
            minutesAsleep: 390,
            timeInBed: 420,
            levels: {
              summary: {
                wake: { minutes: 30 },
                light: { minutes: 200 },
                deep: { minutes: 100 },
                rem: { minutes: 90 },
              },
              data: [
                { dateTime: '2025-05-01T00:00:00Z', level: 'light', seconds: 1800 },
                { dateTime: 'bad-date', level: 'deep', seconds: 600 },
                { dateTime: '2025-05-01T00:30:00Z', level: 'rem', seconds: 900 },
              ],
            },
          },
        ],
      },
    ],
    validConn,
  )
  await runScenario(
    'getDailyHeartRate',
    (prov) => prov.getDailyHeartRate('u1', '2025-05-01'),
    [
      {
        'activities-heart': [
          {
            dateTime: '2025-05-01',
            value: {
              restingHeartRate: 60,
              heartRateZones: [
                { name: 'Fat Burn', min: 95, max: 130, minutes: 25, caloriesOut: 180.5 },
                { name: 'Incomplete', min: 50 },
              ],
            },
          },
        ],
      },
    ],
    validConn,
  )
  await runScenario(
    'getWeight',
    (prov) => prov.getWeight('u1', { start: '2025-05-01', end: '2025-05-07' }),
    [
      {
        weight: [
          { logId: 20, date: '2025-05-02', time: '08:00:00', weight: 72.1, bmi: 22.4, fat: 16.5 },
          { logId: 10, date: '2025-05-01', weight: 72.4 },
        ],
      },
    ],
    validConn,
  )
  await runScenario(
    'proactiveRefresh',
    (prov) => prov.getDailyActivity('u1', '2025-05-01'),
    [
      { access_token: 'fb-at-2', refresh_token: 'fb-rt-2', expires_in: 3600 },
      { summary: { steps: 100 } },
    ],
    expiredConn,
  )
  await runScenario(
    'retry401',
    (prov) => prov.getDailyActivity('u1', '2025-05-01'),
    [
      { httpError: { status: 401 } },
      {
        access_token: 'fb-at-3',
        refresh_token: 'fb-rt-3',
        expires_in: 7200,
        scope: 'activity weight',
      },
      { summary: { steps: 200 } },
    ],
    validConn,
  )
  await runScenario(
    'refreshConnection',
    (prov) => prov.refreshConnection('u1'),
    [{ access_token: 'fb-at-4', refresh_token: 'fb-rt-4', expires_in: 3600 }],
    validConn,
  )
  await runScenario(
    'disconnectRevokeFailsStillRemoves',
    (prov) => prov.disconnect('u1'),
    [{ httpError: { status: 500 }, message: 'leak fb-at-1' }],
    validConn,
  )
  await runScenario(
    'missingConnection',
    (prov) => prov.getDailyActivity('nobody', '2025-05-01'),
    [],
  )
  await runScenario(
    'malformedTokenResp',
    (prov) => prov.refreshConnection('u1'),
    [{ access_token: 'only' }],
    validConn,
  )

  return { nowMs: NOW_MS, baseOpts, initErrors, mappers, cases }
}

// 4. Wearable Oura
const runWearableOura = async () => {
  const baseOpts = {
    clientId: 'oura-client',
    clientSecret: 'oura-secret',
    redirectUri: 'https://app.example/auth/oura/cb',
    apiBaseUrl: 'https://oura.example.test/v2',
    authorizeUrl: 'https://oura.example.test/oauth/authorize',
    tokenUrl: 'https://oura.example.test/oauth/token',
    revokeUrl: 'https://oura.example.test/oauth/revoke',
    timeoutMs: 4500,
  }
  const initErrors = {
    missingRedirect: await capture(() =>
      wearableOura.createProvider({ redirectUri: '', credentialsStore: makeCredStore() }),
    ),
    missingStore: await capture(() =>
      wearableOura.createProvider({ redirectUri: baseOpts.redirectUri, credentialsStore: null }),
    ),
  }

  const mappers = {
    digits: ['1', '2', '3', '4', '9'].map((d) => wearableOura.mapSleepPhaseDigit(d)),
    hypnogram: wearableOura.decodeOuraHypnogram('1122234', '2025-05-01T23:00:00Z'),
    emptyHypnogram: wearableOura.decodeOuraHypnogram('', '2025-05-01T23:00:00Z') ?? null,
    badAnchorHypnogram: wearableOura.decodeOuraHypnogram('123', 'not-a-date') ?? null,
  }

  const cases = []
  const runScenario = async (name, fn, replies, initialCreds = {}, extraOpts = {}) => {
    const calls = []
    setClient(makeHttpClient([...replies], calls))
    const credentialsStore = makeCredStore(initialCreds)
    const prov = wearableOura.createProvider({
      ...baseOpts,
      ...extraOpts,
      credentialsStore,
      randomBytes: deterministicBytes,
      now: () => NOW_MS,
    })
    const outcome = await capture(() => fn(prov))
    cases.push({
      name,
      replies,
      initialCreds,
      extraOpts,
      calls,
      outcome,
      storedCreds: credentialsStore.snapshot(),
    })
  }

  await runScenario(
    'startAuthorizeAndConnect',
    async (prov) => {
      const started = prov.startAuthorize()
      const conn = await prov.connect('u1', 'oura-code-1')
      return { started, conn }
    },
    [
      {
        access_token: 'oura-at-1',
        refresh_token: 'oura-rt-1',
        expires_in: 3600,
        scope: 'daily sleep',
      },
    ],
  )

  const validConn = {
    'oura:u1': {
      userId: 'u1',
      providerAccountId: '',
      accessToken: 'oura-at-1',
      refreshToken: 'oura-rt-1',
      expiresAt: NOW_MS + 60_000,
      scopes: ['daily'],
      connectedAt: NOW_MS - 10_000,
    },
  }
  const expiredConn = { 'oura:u1': { ...validConn['oura:u1'], expiresAt: NOW_MS - 1 } }

  await runScenario(
    'getDailyActivity',
    (prov) => prov.getDailyActivity('u1', '2025-05-01'),
    [
      {
        data: [
          {
            day: '2025-05-01',
            steps: 9100,
            equivalent_walking_distance: 7200,
            total_calories: 2450,
            high_activity_time: 600,
            medium_activity_time: 1800,
            low_activity_time: 3630,
          },
        ],
      },
    ],
    validConn,
  )
  await runScenario(
    'getDailyActivityEmpty',
    (prov) => prov.getDailyActivity('u1', '2025-05-02'),
    [{ data: [] }],
    validConn,
  )
  await runScenario(
    'getDailySleep',
    (prov) => prov.getDailySleep('u1', '2025-05-01'),
    [
      {
        data: [
          {
            id: 'nap-1',
            day: '2025-05-01',
            bedtime_start: '2025-05-01T14:00:00Z',
            bedtime_end: '2025-05-01T14:30:00Z',
            type: 'rest',
            total_sleep_duration: 1500,
          },
          {
            id: 'night-1',
            day: '2025-05-01',
            bedtime_start: '2025-05-01T00:00:00Z',
            bedtime_end: '2025-05-01T07:30:00Z',
            type: 'long_sleep',
            total_sleep_duration: 24_600,
            time_in_bed: 27_000,
            awake_time: 2400,
            light_sleep_duration: 12_000,
            deep_sleep_duration: 6600,
            rem_sleep_duration: 6000,
            efficiency: 91,
            sleep_phase_5_min: '112234',
          },
        ],
      },
    ],
    validConn,
  )
  await runScenario(
    'getDailyHeartRate',
    (prov) => prov.getDailyHeartRate('u1', '2025-05-01'),
    [
      {
        data: [
          { bpm: 72, timestamp: '2025-05-01T10:00:00Z' },
          { bpm: 0, timestamp: '2025-05-01T10:05:00Z' },
          { bpm: 51, timestamp: '2025-05-01T04:00:00Z' },
          { bpm: 64, timestamp: '2025-05-01T08:00:00Z' },
        ],
      },
    ],
    validConn,
  )
  await runScenario(
    'getDailyHeartRateEmpty',
    (prov) => prov.getDailyHeartRate('u1', '2025-05-02'),
    [{ data: [] }],
    validConn,
  )
  await runScenario(
    'getWeight',
    (prov) => prov.getWeight('u1', { start: '2025-05-01', end: '2025-05-07' }),
    [],
    validConn,
  )
  await runScenario(
    'proactiveRefresh',
    (prov) => prov.getDailyActivity('u1', '2025-05-01'),
    [
      { access_token: 'oura-at-2', refresh_token: 'oura-rt-2', expires_in: 3600 },
      { data: [{ day: '2025-05-01', steps: 500 }] },
    ],
    expiredConn,
  )
  await runScenario(
    'retry401',
    (prov) => prov.getDailyActivity('u1', '2025-05-01'),
    [
      { httpError: { status: 401 } },
      { access_token: 'oura-at-3', refresh_token: 'oura-rt-3', expires_in: 3600 },
      { data: [{ day: '2025-05-01', steps: 750 }] },
    ],
    validConn,
  )
  await runScenario(
    'refreshConnection',
    (prov) => prov.refreshConnection('u1'),
    [{ access_token: 'oura-at-4', refresh_token: 'oura-rt-4' }],
    validConn,
  )
  await runScenario(
    'disconnectRevokeFailsStillRemoves',
    (prov) => prov.disconnect('u1'),
    [{ httpError: { status: 502 }, message: 'leak oura-at-1' }],
    validConn,
  )
  await runScenario(
    'missingConnection',
    (prov) => prov.getDailyActivity('nobody', '2025-05-01'),
    [],
  )

  return { nowMs: NOW_MS, baseOpts, initErrors, mappers, cases }
}

const output = {
  calendarGoogle: await runCalendarGoogle(),
  calendarMicrosoft: await runCalendarMicrosoft(),
  wearableFitbit: await runWearableFitbit(),
  wearableOura: await runWearableOura(),
}

process.stdout.write(JSON.stringify(output))
