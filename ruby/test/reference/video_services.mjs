const out = { zoom: [], dailyCo: [], livekit: [] }
let activeFetch = null
globalThis.fetch = (url, init) => activeFetch(url, init)

function normHeaders(h) {
  if (!h) return {}
  if (h instanceof Headers) {
    const obj = {}
    h.forEach((v, k) => {
      obj[k.toLowerCase()] = v
    })
    return obj
  }
  const obj = {}
  for (const [k, v] of Object.entries(h)) obj[k.toLowerCase()] = v
  return obj
}

function decodeJwt(token) {
  const parts = token.split('.')
  return {
    header: JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')),
    payload: JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')),
  }
}

function makeMockFetch(replies, calls) {
  let idx = 0
  return async (url, init = {}) => {
    const method = (init.method ?? 'GET').toUpperCase()
    const body = typeof init.body === 'string' ? init.body : null
    calls.push({ url: String(url), method, headers: normHeaders(init.headers), body })
    const reply = replies[idx++] ?? { status: 200, body: {} }
    const status = reply.status ?? 200
    if (status === 204) return new Response(null, { status: 204 })
    const raw = typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body ?? {})
    return new Response(raw, {
      status,
      statusText: reply.statusText ?? '',
      headers: reply.headers ?? { 'content-type': 'application/json' },
    })
  }
}

// 1. @molecule/api-video-meetings-zoom
{
  const { createProvider } = await import('@molecule/api-video-meetings-zoom')
  let clock = 1_700_000_000_000
  const baseCfg = {
    accountId: 'acc-1',
    clientId: 'cid-1',
    clientSecret: 'csec-1',
    baseUrl: 'https://zoom.test/v2/',
    oauthUrl: 'https://zoom.test/oauth/token',
    now: () => clock,
  }
  const provider = createProvider(baseCfg)
  const userProvider = createProvider({
    baseUrl: 'https://zoom.test/v2',
    accessToken: () => 'user-tok-9',
  })

  async function run(name, target, op, args, replies, advanceMs = 0) {
    clock += advanceMs
    const calls = []
    activeFetch = makeMockFetch(replies, calls)
    let outcome
    try {
      const converted = args.map((a) =>
        a && typeof a === 'object' && typeof a.startTime === 'string'
          ? { ...a, startTime: new Date(a.startTime) }
          : a,
      )
      const res = await target[op](...converted)
      outcome = { result: res === undefined ? null : res }
    } catch (e) {
      outcome = { error: e.message }
    }
    out.zoom.push({ name, op, args, replies, advanceMs, calls, outcome })
  }

  try {
    createProvider({})
  } catch (e) {
    out.zoom.push({
      name: 'missing_creds',
      op: 'ctor',
      args: [{}],
      replies: [],
      advanceMs: 0,
      calls: [],
      outcome: { error: e.message },
    })
  }

  const rawMeeting = {
    id: 987654321,
    topic: 'Sprint Planning',
    agenda: 'Backlog grooming',
    type: 2,
    start_time: '2026-06-01T15:00:00.000Z',
    duration: 45,
    timezone: 'UTC',
    password: 'pw1',
    join_url: 'https://zoom.test/j/987654321',
    start_url: 'https://zoom.test/s/987654321',
    settings: { host_video: true, waiting_room: true, auto_recording: 'cloud', approval_type: 0 },
  }

  await run(
    'create_and_oauth',
    provider,
    'createMeeting',
    [
      {
        topic: 'Sprint Planning',
        agenda: 'Backlog grooming',
        startTime: '2026-06-01T15:00:00.000Z',
        durationMinutes: 45,
        timezone: 'UTC',
        password: 'pw1',
        settings: {
          hostVideo: true,
          waitingRoom: true,
          autoRecording: 'cloud',
          extra: { approval_type: 0 },
        },
      },
    ],
    [{ body: { access_token: 'ztok-1', expires_in: 3600 } }, { body: rawMeeting }],
  )
  await run('get_cached_token', provider, 'getMeeting', ['987654321'], [{ body: rawMeeting }])
  await run(
    'get_404_null',
    provider,
    'getMeeting',
    ['missing'],
    [{ status: 404, body: { message: 'Not found' } }],
  )
  await run(
    'get_500_error',
    provider,
    'getMeeting',
    ['boom'],
    [{ status: 500, body: { message: 'Server exploded' } }],
  )
  await run(
    'update_patch_and_get',
    provider,
    'updateMeeting',
    ['987654321', { topic: 'Renamed' }],
    [{ status: 204 }, { body: { ...rawMeeting, topic: 'Renamed' } }],
  )
  await run('delete_ok', provider, 'deleteMeeting', ['987654321'], [{ status: 204 }])
  await run(
    'delete_404',
    provider,
    'deleteMeeting',
    ['gone'],
    [{ status: 404, body: { error: 'Not found' } }],
  )
  await run(
    'list_meetings',
    provider,
    'listMeetings',
    ['user@ex.test', { type: 'instant', pageSize: 10, pageToken: 'p1' }],
    [{ body: { meetings: [rawMeeting], next_page_token: 'p2' } }],
  )
  await run(
    'oauth_refresh_after_expiry',
    provider,
    'getMeeting',
    ['987654321'],
    [{ body: { access_token: 'ztok-2', expires_in: 3600 } }, { body: rawMeeting }],
    3_600_000,
  )
  await run(
    'user_token_mode',
    userProvider,
    'createMeeting',
    [{ topic: 'Instant' }, 'u-42'],
    [{ body: { id: 1, topic: 'Instant', type: 1, join_url: 'https://zoom.test/j/1' } }],
  )
  const badOauth = createProvider({ ...baseCfg, clientSecret: 'wrong' })
  await run(
    'oauth_fail_401',
    badOauth,
    'getMeeting',
    ['1'],
    [{ status: 401, statusText: 'Unauthorized', body: {} }],
  )
  const emptyOauth = createProvider({ ...baseCfg })
  await run('oauth_no_token', emptyOauth, 'getMeeting', ['1'], [{ body: {} }])
}

// 2. @molecule/api-video-rooms-daily-co
{
  const { createProvider } = await import('@molecule/api-video-rooms-daily-co')
  const provider = createProvider({ apiKey: 'daily-key-1', baseUrl: 'https://daily.test/v1/' })

  async function run(name, op, args, replies) {
    const calls = []
    activeFetch = makeMockFetch(replies, calls)
    let outcome
    try {
      const converted = args.map((a) =>
        a && typeof a === 'object' && typeof a.expiresAt === 'string'
          ? { ...a, expiresAt: new Date(a.expiresAt) }
          : a,
      )
      const res = await provider[op](...converted)
      outcome = { result: res === undefined ? null : res }
    } catch (e) {
      outcome = { error: e.message }
    }
    out.dailyCo.push({ name, op, args, replies, calls, outcome })
  }

  try {
    createProvider({})
  } catch (e) {
    out.dailyCo.push({
      name: 'missing_key',
      op: 'ctor',
      args: [{}],
      replies: [],
      calls: [],
      outcome: { error: e.message },
    })
  }

  await run(
    'create_room_recording',
    'createRoom',
    [
      {
        name: 'standup',
        privacy: 'private',
        maxParticipants: 12,
        recording: true,
        expiresAt: '2026-07-01T12:00:00.000Z',
      },
    ],
    [
      {
        body: {
          name: 'standup',
          url: 'https://ex.daily.co/standup',
          privacy: 'private',
          config: { exp: 1782907200, max_participants: 12, enable_recording: 'cloud' },
        },
      },
    ],
  )
  await run(
    'create_room_recording_false',
    'createRoom',
    [{ name: 'quiet', recording: false }],
    [{ body: { name: 'quiet', url: 'https://ex.daily.co/quiet', config: {} } }],
  )
  await run(
    'get_room_ok',
    'getRoom',
    ['standup'],
    [
      {
        body: {
          name: 'standup',
          url: 'https://ex.daily.co/standup',
          config: { enable_recording: 'off' },
        },
      },
    ],
  )
  await run('get_room_404', 'getRoom', ['missing'], [{ status: 404, body: { error: 'not-found' } }])
  await run(
    'get_room_500',
    'getRoom',
    ['err'],
    [{ status: 500, body: { info: 'Daily unavailable' } }],
  )
  await run('delete_room_ok', 'deleteRoom', ['standup'], [{ status: 204 }])
  await run(
    'delete_room_404',
    'deleteRoom',
    ['gone'],
    [{ status: 404, body: { error: 'not-found' } }],
  )
  await run(
    'create_token',
    'createMeetingToken',
    ['standup', { isOwner: true, userName: 'Alice', expiresAt: '2026-07-01T13:00:00.000Z' }],
    [{ body: { token: 'daily-tok-xyz' } }],
  )
  await run(
    'list_recordings',
    'listRecordings',
    ['standup'],
    [
      {
        body: {
          data: [
            {
              id: 'r1',
              room_name: 'standup',
              start_ts: 1700000000,
              duration: 120,
              status: 'finished',
              download_link: 'https://dl.test/1.mp4',
            },
            { id: 'r2', room_name: 'standup', status: 'in-progress' },
            { id: 'r3', room_name: 'standup', status: 'canceled' },
            { id: 'r4', room_name: 'standup', status: 'deleted' },
          ],
        },
      },
    ],
  )
}

// 3. @molecule/api-video-rooms-livekit
{
  const { createProvider } = await import('@molecule/api-video-rooms-livekit')
  const baseCfg = {
    host: 'wss://lk.example.test/',
    apiKey: 'lk-key',
    apiSecret: 'super-secret-value-32chars-long!!',
  }
  const provider = createProvider(baseCfg)
  const recProvider = createProvider({
    ...baseCfg,
    recordingEgress: (room) => ({ room: { roomName: room } }),
  })

  async function run(name, target, op, args, replies) {
    const calls = []
    activeFetch = async (url, init = {}) => {
      const method = (init.method ?? 'GET').toUpperCase()
      const body = typeof init.body === 'string' ? init.body : null
      const headers = normHeaders(init.headers)
      const authTok = headers.authorization?.replace(/^Bearer\s+/, '')
      const authClaims = authTok ? decodeJwt(authTok).payload : null
      calls.push({
        url: String(url),
        method,
        body: body ? JSON.parse(body) : null,
        authIss: authClaims?.iss,
        authVideo: authClaims?.video,
      })
      const reply = replies.shift() ?? { status: 200, body: {} }
      const status = reply.status ?? 200
      const raw = typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body ?? {})
      return new Response(raw, {
        status,
        headers: reply.headers ?? { 'content-type': 'application/json' },
      })
    }
    let outcome
    try {
      const res = await target[op](...args)
      if (op === 'createMeetingToken') {
        const dec = decodeJwt(res)
        outcome = {
          result: {
            alg: dec.header.alg,
            iss: dec.payload.iss,
            sub: args[1]?.userName ? dec.payload.sub : '<UUID>',
            name: dec.payload.name ?? null,
            video: dec.payload.video,
            ttl: dec.payload.exp - dec.payload.nbf,
          },
        }
      } else if (op === 'createRoom' && res && res.token) {
        const dec = decodeJwt(res.token)
        outcome = {
          result: {
            ...res,
            token: {
              alg: dec.header.alg,
              iss: dec.payload.iss,
              video: dec.payload.video,
              ttl: dec.payload.exp - dec.payload.nbf,
            },
          },
        }
      } else {
        outcome = { result: res === undefined ? null : res }
      }
    } catch (e) {
      outcome = { error: e.message }
    }
    out.livekit.push({ name, op, args, replies: replies.length ? replies : [], calls, outcome })
  }

  for (const [label, cfg] of [
    ['missing_host', { apiKey: 'k', apiSecret: 's' }],
    ['missing_key', { host: 'https://lk.test', apiSecret: 's' }],
    ['missing_secret', { host: 'https://lk.test', apiKey: 'k' }],
  ]) {
    try {
      createProvider(cfg)
    } catch (e) {
      out.livekit.push({
        name: label,
        op: 'ctor',
        args: [cfg],
        replies: [],
        calls: [],
        outcome: { error: e.message },
      })
    }
  }

  const createReplies1 = [
    { body: { name: 'standup', maxParticipants: 10, activeRecording: false } },
  ]
  await run(
    'create_room',
    provider,
    'createRoom',
    [{ name: 'standup', maxParticipants: 10 }],
    [...createReplies1],
  )
  out.livekit.at(-1).replies = createReplies1

  await run(
    'create_public_rejected',
    provider,
    'createRoom',
    [{ name: 'pub', privacy: 'public' }],
    [],
  )
  await run('create_rec_no_egress', provider, 'createRoom', [{ name: 'rec', recording: true }], [])

  const recReplies = [{ body: { name: 'rec-ok', maxParticipants: 4 } }]
  await run(
    'create_rec_with_egress',
    recProvider,
    'createRoom',
    [{ name: 'rec-ok', maxParticipants: 4, recording: true }],
    [...recReplies],
  )
  out.livekit.at(-1).replies = recReplies

  const getReplies = [
    { body: { rooms: [{ name: 'standup', maxParticipants: 10, activeRecording: true }] } },
  ]
  await run('get_room_found', provider, 'getRoom', ['standup'], [...getReplies])
  out.livekit.at(-1).replies = getReplies

  const missReplies = [{ body: { rooms: [] } }]
  await run('get_room_missing', provider, 'getRoom', ['nope'], [...missReplies])
  out.livekit.at(-1).replies = missReplies

  const delOk = [{ body: {} }]
  await run('delete_room_ok', provider, 'deleteRoom', ['standup'], [...delOk])
  out.livekit.at(-1).replies = delOk

  const del404 = [{ status: 404, body: { code: 'not_found', msg: 'room not found' } }]
  await run('delete_room_not_found', provider, 'deleteRoom', ['gone'], [...del404])
  out.livekit.at(-1).replies = del404

  const del500 = [
    { status: 500, body: { code: 'internal', msg: 'boom super-secret-value-32chars-long!!' } },
  ]
  await run('delete_room_redacted', provider, 'deleteRoom', ['err'], [...del500])
  out.livekit.at(-1).replies = del500

  await run(
    'token_guest',
    provider,
    'createMeetingToken',
    ['standup', { userName: 'Bob', isOwner: false }],
    [],
  )
  await run(
    'token_owner',
    provider,
    'createMeetingToken',
    ['standup', { userName: 'Alice', isOwner: true }],
    [],
  )
  await run('token_anon', provider, 'createMeetingToken', ['standup'], [])

  const recListReplies = [
    {
      body: {
        items: [
          {
            egressId: 'EG_1',
            roomName: 'standup',
            status: 'EGRESS_COMPLETE',
            startedAt: '1700000000000000000',
            fileResults: [{ location: 's3://bucket/rec.mp4', duration: '125000000000' }],
          },
          {
            egressId: 'EG_2',
            roomName: 'standup',
            status: 'EGRESS_ACTIVE',
            startedAt: '1700000100',
          },
          { egressId: 'EG_3', roomName: 'standup', status: 'EGRESS_FAILED' },
        ],
      },
    },
  ]
  await run('list_recordings', provider, 'listRecordings', ['standup'], [...recListReplies])
  out.livekit.at(-1).replies = recListReplies
}

console.log(JSON.stringify(out))
