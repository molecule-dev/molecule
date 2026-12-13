import { createHmac } from 'node:crypto'
import { createProvider as createZoom } from '@molecule/api-video-meetings-zoom'
import { createProvider as createDaily } from '@molecule/api-video-rooms-daily-co'
import { createProvider as createLiveKit } from '@molecule/api-video-rooms-livekit'
import { createProvider as createFitbit } from '@molecule/api-wearable-fitbit'
import { createProvider as createOura } from '@molecule/api-wearable-oura'
import { createProvider as createRxNorm } from '@molecule/api-drug-database-rxnorm'
import { provider as hellosign } from '@molecule/api-esign-hellosign'
import { createProvider as createOff } from '@molecule/api-nutrition-database-open-food-facts'
import { setClient as setHttpClient } from '@molecule/api-http'

const kind = process.argv[2]
const normalize = (v) => JSON.parse(JSON.stringify(v))

function mockFetch(routes) {
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase()
    const headers = {}
    if (init.headers instanceof Headers) {
      init.headers.forEach((v, k) => {
        headers[k.toLowerCase()] = v
      })
    } else if (init.headers) {
      for (const [k, v] of Object.entries(init.headers)) {
        headers[k.toLowerCase()] = String(v)
      }
    }
    const body =
      typeof init.body === 'string'
        ? init.body
        : init.body instanceof FormData
          ? '[multipart]'
          : null
    calls.push({ method, url: String(url), headers, body })
    const next = routes.shift()
    if (!next) throw new Error(`Unexpected fetch: ${method} ${url}`)
    const status = next.status ?? 200
    const respHeaders = new Headers(next.headers ?? { 'content-type': 'application/json' })
    const text =
      status === 204
        ? null
        : next.raw !== undefined
          ? next.raw
          : typeof next.body === 'string'
            ? next.body
            : JSON.stringify(next.body ?? {})
    return new Response(text, { status, headers: respHeaders })
  }
  return calls
}

if (kind === 'video-meetings-zoom') {
  const calls = mockFetch([
    { body: { access_token: 'zm_tok_1', expires_in: 3600 } },
    {
      body: {
        id: 123456,
        topic: 'Sprint Planning',
        agenda: 'Q4 roadmap',
        type: 2,
        start_time: '2026-12-20T15:00:00Z',
        duration: 45,
        timezone: 'UTC',
        password: 'pw1',
        join_url: 'https://zoom.test/j/123456',
        start_url: 'https://zoom.test/s/123456',
        settings: { host_video: true, waiting_room: true, auto_recording: 'cloud', custom_flag: 1 },
      },
    },
    { status: 404, body: { message: 'Meeting not found' } },
    { status: 204, body: '' },
    {
      body: {
        id: 123456,
        topic: 'Updated Sprint',
        join_url: 'https://zoom.test/j/123456',
        type: 2,
      },
    },
    { status: 204, body: '' },
    {
      body: {
        meetings: [{ id: 777, topic: 'Standup', join_url: 'https://zoom.test/j/777', type: 8 }],
        next_page_token: 'pg2',
      },
    },
  ])
  const p = createZoom({
    accountId: 'acc1',
    clientId: 'cid1',
    clientSecret: 'csec1',
    baseUrl: 'https://zoom.test/v2',
    oauthUrl: 'https://zoom.test/oauth/token',
    now: () => 1700000000000,
  })
  const created = await p.createMeeting(
    {
      topic: 'Sprint Planning',
      agenda: 'Q4 roadmap',
      startTime: new Date('2026-12-20T15:00:00.000Z'),
      durationMinutes: 45,
      timezone: 'UTC',
      password: 'pw1',
      settings: {
        hostVideo: true,
        waitingRoom: true,
        autoRecording: 'cloud',
        extra: { custom_flag: 1 },
      },
    },
    'host@example.com',
  )
  const missing = await p.getMeeting('999')
  const updated = await p.updateMeeting('123456', { topic: 'Updated Sprint' })
  await p.deleteMeeting('123456')
  const listed = await p.listMeetings('host@example.com', {
    type: 'instant',
    pageSize: 10,
    pageToken: 'pg1',
  })
  console.log(JSON.stringify(normalize({ created, missing, updated, listed, calls })))
} else if (kind === 'video-rooms-daily-co') {
  const calls = mockFetch([
    {
      body: {
        name: 'standup-1',
        url: 'https://demo.daily.co/standup-1',
        privacy: 'private',
        config: { exp: 1800000000, max_participants: 8, enable_recording: 'cloud' },
      },
    },
    { status: 404, body: { error: 'not-found' } },
    { body: { token: 'daily_tok_xyz' } },
    {
      body: {
        data: [
          {
            id: 'rec_1',
            room_name: 'standup-1',
            start_ts: 1700000000,
            duration: 120,
            status: 'finished',
            download_link: 'https://daily.test/rec_1.mp4',
          },
        ],
      },
    },
    { status: 404, body: { error: 'not-found' } },
  ])
  const p = createDaily({ apiKey: 'daily_key_1', baseUrl: 'https://daily.test/v1' })
  const room = await p.createRoom({
    name: 'standup-1',
    privacy: 'private',
    expiresAt: new Date(1800000000 * 1000),
    maxParticipants: 8,
    recording: true,
  })
  const missing = await p.getRoom('ghost')
  const token = await p.createMeetingToken('standup-1', {
    isOwner: true,
    userName: 'Alice',
    expiresAt: new Date(1800000000 * 1000),
  })
  const recordings = await p.listRecordings('standup-1')
  await p.deleteRoom('ghost')
  console.log(JSON.stringify(normalize({ room, missing, token, recordings, calls })))
} else if (kind === 'video-rooms-livekit') {
  const p = createLiveKit({
    host: 'https://lk.example.com',
    apiKey: 'lk_key',
    apiSecret: 'super_secret_livekit_key_1234567890',
    roomServiceClient: {
      createRoom: async (opts) => ({
        name: opts.name,
        maxParticipants: opts.maxParticipants ?? 0,
        activeRecording: false,
      }),
      deleteRoom: async () => {},
      listRooms: async (names) => [{ name: names[0], maxParticipants: 12, activeRecording: true }],
    },
    egressClient: {
      listEgress: async ({ roomName }) => [
        {
          egressId: 'EG_1',
          roomName,
          status: 3,
          startedAt: BigInt(1700000000) * BigInt(1e9),
          fileResults: [{ location: 's3://bucket/EG_1.mp4', duration: BigInt(65) * BigInt(1e9) }],
        },
      ],
    },
  })
  const created = await p.createRoom({ name: 'lk-room', maxParticipants: 12 })
  const fetched = await p.getRoom('lk-room')
  const tok = await p.createMeetingToken('lk-room', { isOwner: true, userName: 'Bob' })
  const tokPayload = JSON.parse(Buffer.from(tok.split('.')[1], 'base64url').toString('utf8'))
  const recordings = await p.listRecordings('lk-room')
  let pubErr = ''
  try {
    await p.createRoom({ name: 'bad', privacy: 'public' })
  } catch (e) {
    pubErr = e.message
  }
  let recErr = ''
  try {
    await p.createRoom({ name: 'bad2', recording: true })
  } catch (e) {
    recErr = e.message
  }
  const createdNoTok = { ...created }
  delete createdNoTok.token
  console.log(
    JSON.stringify(
      normalize({
        created: createdNoTok,
        hasToken: typeof created.token === 'string' && created.token.split('.').length === 3,
        fetched,
        tokClaims: {
          iss: tokPayload.iss,
          sub: tokPayload.sub,
          name: tokPayload.name,
          video: tokPayload.video,
        },
        recordings,
        pubErr,
        recErr,
      }),
    ),
  )
} else if (kind === 'wearable-fitbit') {
  const calls = []
  const queue = [
    {
      data: {
        access_token: 'fb_at_1',
        refresh_token: 'fb_rt_1',
        expires_in: 3600,
        scope: 'activity sleep',
        user_id: 'FB123',
      },
    },
    {
      data: {
        summary: {
          steps: 9500,
          distances: [{ activity: 'total', distance: 7.2 }],
          caloriesOut: 2200,
          fairlyActiveMinutes: 20,
          veryActiveMinutes: 15,
          lightlyActiveMinutes: 45,
          floors: 10,
          elevation: 30,
          restingHeartRate: 58,
        },
      },
    },
    {
      data: {
        sleep: [
          {
            logId: 55,
            dateOfSleep: '2026-12-10',
            startTime: '2026-12-09T23:00:00.000Z',
            endTime: '2026-12-10T07:00:00.000Z',
            duration: 28800000,
            efficiency: 94,
            isMainSleep: true,
            minutesAsleep: 450,
            timeInBed: 480,
            levels: {
              summary: {
                wake: { minutes: 30 },
                deep: { minutes: 90 },
                rem: { minutes: 100 },
                light: { minutes: 260 },
              },
              data: [{ dateTime: '2026-12-09T23:00:00.000Z', level: 'light', seconds: 600 }],
            },
          },
        ],
      },
    },
    {
      data: {
        'activities-heart': [
          {
            dateTime: '2026-12-10',
            value: {
              restingHeartRate: 58,
              heartRateZones: [
                { name: 'Fat Burn', min: 100, max: 135, minutes: 32, caloriesOut: 210 },
              ],
            },
          },
        ],
      },
    },
    {
      data: {
        weight: [
          { logId: 99, date: '2026-12-10', time: '08:00:00', weight: 74.5, bmi: 22.8, fat: 16.2 },
        ],
      },
    },
    { data: {} },
  ]
  setHttpClient({
    request: async () => {
      throw new Error('unused')
    },
    get: async (url, config) => {
      calls.push({ method: 'GET', url, headers: config?.headers })
      return { status: 200, statusText: 'OK', headers: {}, data: queue.shift().data }
    },
    post: async (url, data, config) => {
      calls.push({ method: 'POST', url, body: data, headers: config?.headers })
      return { status: 200, statusText: 'OK', headers: {}, data: queue.shift().data }
    },
    put: async () => {
      throw new Error('unused')
    },
    patch: async () => {
      throw new Error('unused')
    },
    delete: async () => {
      throw new Error('unused')
    },
    setAuthToken: () => {},
    getAuthToken: () => null,
    onAuthError: () => () => {},
  })
  const conns = new Map()
  const verifiers = new Map()
  const p = createFitbit({
    clientId: 'fb_cid',
    clientSecret: 'fb_sec',
    redirectUri: 'https://app.test/cb',
    credentialsStore: {
      read: async (uid, prov) => conns.get(`${uid}:${prov}`) ?? null,
      write: async (prov, c) => {
        conns.set(`${c.userId}:${prov}`, c)
      },
      remove: async (uid, prov) => {
        conns.delete(`${uid}:${prov}`)
      },
    },
    codeVerifierStore: {
      put: async (k, v) => {
        verifiers.set(k, v)
      },
      take: async (k) => {
        const v = verifiers.get(k) ?? null
        verifiers.delete(k)
        return v
      },
    },
    randomBytes: (n) => new Uint8Array(n).fill(7),
    now: () => 1700000000000,
  })
  const auth = await p.startAuthorize()
  const verifier = verifiers.get(auth.state)
  verifiers.set('code_1', verifier)
  const conn = await p.connect('u1', 'code_1')
  const activity = await p.getDailyActivity('u1', '2026-12-10')
  const sleep = await p.getDailySleep('u1', '2026-12-10')
  const hr = await p.getDailyHeartRate('u1', '2026-12-10')
  const weight = await p.getWeight('u1', { start: '2026-12-01', end: '2026-12-10' })
  await p.disconnect('u1')
  console.log(
    JSON.stringify(
      normalize({ auth, conn, activity, sleep, hr, weight, remaining: conns.size, calls }),
    ),
  )
} else if (kind === 'wearable-oura') {
  const calls = []
  const queue = [
    {
      data: {
        access_token: 'ou_at_1',
        refresh_token: 'ou_rt_1',
        expires_in: 3600,
        scope: 'daily heartrate',
      },
    },
    {
      data: {
        data: [
          {
            day: '2026-12-10',
            steps: 8100,
            equivalent_walking_distance: 6200,
            total_calories: 2100,
            high_activity_time: 600,
            medium_activity_time: 1200,
            low_activity_time: 1800,
          },
        ],
      },
    },
    {
      data: {
        data: [
          {
            id: 'sl_1',
            day: '2026-12-10',
            bedtime_start: '2026-12-09T23:00:00.000Z',
            bedtime_end: '2026-12-10T06:30:00.000Z',
            type: 'long_sleep',
            total_sleep_duration: 24000,
            time_in_bed: 27000,
            awake_time: 1800,
            light_sleep_duration: 12000,
            deep_sleep_duration: 6000,
            rem_sleep_duration: 6000,
            efficiency: 89,
            sleep_phase_5_min: '221134',
          },
        ],
      },
    },
    {
      data: {
        data: [
          { bpm: 72, timestamp: '2026-12-10T08:00:00Z' },
          { bpm: 54, timestamp: '2026-12-10T04:00:00Z' },
        ],
      },
    },
    { data: {} },
  ]
  setHttpClient({
    request: async () => {
      throw new Error('unused')
    },
    get: async (url, config) => {
      calls.push({ method: 'GET', url, headers: config?.headers })
      return { status: 200, statusText: 'OK', headers: {}, data: queue.shift().data }
    },
    post: async (url, data, config) => {
      calls.push({ method: 'POST', url, body: data, headers: config?.headers })
      return { status: 200, statusText: 'OK', headers: {}, data: queue.shift().data }
    },
    put: async () => {
      throw new Error('unused')
    },
    patch: async () => {
      throw new Error('unused')
    },
    delete: async () => {
      throw new Error('unused')
    },
    setAuthToken: () => {},
    getAuthToken: () => null,
    onAuthError: () => () => {},
  })
  const conns = new Map()
  const p = createOura({
    clientId: 'ou_cid',
    clientSecret: 'ou_sec',
    redirectUri: 'https://app.test/oura',
    credentialsStore: {
      read: async (uid, prov) => conns.get(`${uid}:${prov}`) ?? null,
      write: async (prov, c) => {
        conns.set(`${c.userId}:${prov}`, c)
      },
      remove: async (uid, prov) => {
        conns.delete(`${uid}:${prov}`)
      },
    },
    randomBytes: (n) => new Uint8Array(n).fill(5),
    now: () => 1700000000000,
  })
  const auth = p.startAuthorize()
  const conn = await p.connect('u1', 'code_2')
  const activity = await p.getDailyActivity('u1', '2026-12-10')
  const sleep = await p.getDailySleep('u1', '2026-12-10')
  const hr = await p.getDailyHeartRate('u1', '2026-12-10')
  const weight = await p.getWeight('u1', { start: '2026-12-01', end: '2026-12-10' })
  await p.disconnect('u1')
  console.log(
    JSON.stringify(
      normalize({ auth, conn, activity, sleep, hr, weight, remaining: conns.size, calls }),
    ),
  )
} else if (kind === 'drug-database-rxnorm') {
  const calls = mockFetch([
    {
      body: {
        drugGroup: {
          conceptGroup: [
            {
              tty: 'SCD',
              conceptProperties: [
                { rxcui: '860975', name: 'metformin 500 MG Oral Tablet', tty: 'SCD' },
              ],
            },
            {
              tty: 'SBD',
              conceptProperties: [{ rxcui: '860976', name: 'Glucophage 500 MG', tty: 'SBD' }],
            },
          ],
        },
      },
    },
    { body: { properties: { rxcui: '860975', name: 'metformin 500 MG Oral Tablet', tty: 'SCD' } } },
    {
      body: {
        relatedGroup: {
          conceptGroup: [
            { tty: 'IN', conceptProperties: [{ rxcui: '6809', name: 'metformin', tty: 'IN' }] },
            { tty: 'BN', conceptProperties: [{ rxcui: '151392', name: 'Glucophage', tty: 'BN' }] },
            { tty: 'DF', conceptProperties: [{ rxcui: '317541', name: 'Oral Tablet', tty: 'DF' }] },
          ],
        },
      },
    },
    {
      body: {
        fullInteractionTypeGroup: [
          {
            sourceName: 'DrugBank',
            fullInteractionType: [
              {
                minConcept: [{ rxcui: '6809' }, { rxcui: '11289' }],
                interactionPair: [{ severity: 'high', description: 'Increased risk of bleeding' }],
              },
            ],
          },
        ],
      },
    },
    { status: 404, body: {} },
    { body: { ndcGroup: { ndcList: { ndc: ['00087-6060-05', '00087-6060-10'] } } } },
  ])
  const p = createRxNorm({ baseUrl: 'https://rxnav.test/REST' })
  const search = await p.searchDrug('metformin')
  const detail = await p.getDrug('860975')
  const interactions = await p.checkInteractions(['6809', '11289'])
  const deprecated = await p.checkInteractions(['6809', '9999'])
  const ndcs = await p.getNDCs('860975')
  console.log(JSON.stringify(normalize({ search, detail, interactions, deprecated, ndcs, calls })))
} else if (kind === 'esign-hellosign') {
  process.env.HELLOSIGN_API_KEY = 'hs_test_secret_key'
  const calls = mockFetch([
    {
      body: {
        signature_request: {
          signature_request_id: 'sr_1',
          is_complete: false,
          signatures: [
            {
              signer_name: 'Alice',
              signer_email_address: 'alice@example.com',
              signer_role: 'Client',
              status_code: 'awaiting_signature',
            },
          ],
        },
      },
    },
    {
      body: {
        signature_request: {
          signature_request_id: 'sr_1',
          is_complete: true,
          signatures: [
            {
              signer_name: 'Alice',
              signer_email_address: 'alice@example.com',
              status_code: 'signed',
              signed_at: 1700000000,
            },
          ],
        },
      },
    },
    { raw: '%PDF-1.4-signed' },
    { body: {} },
  ])
  const created = await hellosign.createSignatureRequest({
    title: 'NDA',
    message: 'Please sign',
    document: { url: 'https://docs.test/nda.pdf' },
    signers: [{ name: 'Alice', email: 'alice@example.com', role: 'Client' }],
    ccs: ['legal@example.com'],
  })
  const fetched = await hellosign.getSignatureRequest('sr_1')
  const pdf = (await hellosign.getSignedDocument('sr_1')).toString('utf8')
  await hellosign.cancelSignatureRequest('sr_1')
  const eventTime = '1700000001'
  const eventType = 'signature_request_all_signed'
  const eventHash = createHmac('sha256', 'hs_test_secret_key')
    .update(eventTime + eventType)
    .digest('hex')
  const webhook = await hellosign.processWebhook(
    {},
    {
      json: JSON.stringify({
        event: { event_time: eventTime, event_type: eventType, event_hash: eventHash },
        signature_request: {
          signature_request_id: 'sr_1',
          signatures: [{ signer_email_address: 'alice@example.com', status_code: 'signed' }],
        },
      }),
    },
  )
  let badHashErr = ''
  try {
    await hellosign.processWebhook(
      {},
      { event: { event_time: eventTime, event_type: eventType, event_hash: '00'.repeat(32) } },
    )
  } catch (e) {
    badHashErr = e.message
  }
  console.log(JSON.stringify(normalize({ created, fetched, pdf, webhook, badHashErr, calls })))
} else if (kind === 'nutrition-database-open-food-facts') {
  const calls = mockFetch([
    {
      body: {
        products: [
          {
            code: '3017620422003',
            product_name: 'Nutella',
            brands: 'Ferrero, Nutella',
            image_front_url: 'https://img.test/nutella.jpg',
            ingredients_text: 'Sugar, palm oil, hazelnuts',
            serving_size: '15 g',
            serving_quantity: 15,
            nutriments: {
              'energy-kcal_100g': 539,
              proteins_100g: 6.3,
              fat_100g: 30.9,
              'saturated-fat_100g': 10.6,
              carbohydrates_100g: 57.5,
              sugars_100g: 56.3,
              fiber_100g: 3.4,
              salt_100g: 0.107,
              'energy-kcal_serving': 80,
              proteins_serving: 0.9,
            },
          },
        ],
      },
    },
    {
      body: {
        status: 1,
        product: {
          code: '5449000000996',
          product_name_en: 'Coca-Cola',
          brands: 'Coca-Cola',
          quantity: '330 ml',
          nutriments: { 'energy-kcal_100g': 42, sugars_100g: 10.6, sodium_100g: 0.01 },
        },
      },
    },
    { body: { status: 0 } },
    { status: 429, headers: { 'retry-after': '12' }, body: {} },
  ])
  const p = createOff({ baseUrl: 'https://off.test', userAgent: 'TestApp/1.0' })
  const search = await p.searchFood('nutella', { limit: 5, page: 2 })
  const byBarcode = await p.getFoodByBarcode('5449000000996')
  const missing = await p.getFood('000000')
  let rateErr = null
  try {
    await p.getFood('999')
  } catch (e) {
    rateErr = { code: e.code, retryAfterSeconds: e.retryAfterSeconds }
  }
  console.log(JSON.stringify(normalize({ search, byBarcode, missing, rateErr, calls })))
}
