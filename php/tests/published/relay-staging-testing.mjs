import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  authorizationFor,
  createRelayClient,
  createRelayFetch,
  isRelayEndpoint,
  statusTextFor,
  upstreamHeaders,
} from '@molecule/api-http-relay'
import {
  containerStatus,
  fallbackPort,
  generateApiDeploymentArtifacts,
  generateAppDockerfile,
  generateComposeFile,
  generateNginxConf,
  isComposeVersionSufficient,
  isContainerHealthy,
  parseComposeVersion,
  provider as composeStaging,
} from '@molecule/api-staging-docker-compose'
import {
  createDeviceFixture,
  createMany,
  createMockCache,
  createMockDatabase,
  createMockEmail,
  createMockLogger,
  createMockQueue,
  createSessionFixture,
  createSpy,
  createUserFixture,
  expectThrows,
  waitFor,
} from '@molecule/api-testing'
import {
  applySemanticRules,
  compileFixtureRoutes,
  createMockServer,
  createSeededRandom,
  fixtureResponse,
  futureDate,
  generateFixtures,
  generateRecords,
  matchFixtureRoute,
  parseState,
  randomDollars,
  recentDate,
  seededUUID,
  seedFromPath,
  serializeFixtureSet,
  unmatchedFixtureResponse,
} from '@molecule/api-mock-server'

const kind = process.argv[2]
const normalize = (v) => JSON.parse(JSON.stringify(v))

if (kind === 'http-relay') {
  const authChecks = [
    authorizationFor('proj_1:mac_abc'),
    authorizationFor('Basic alreadyEncoded'),
    authorizationFor('rawToken'),
  ]
  const endpointChecks = [
    isRelayEndpoint(
      new URL('https://api.molecule.dev/api/egress-relay/'),
      new URL('https://api.molecule.dev/api/egress-relay'),
    ),
    isRelayEndpoint(
      new URL('https://api.molecule.dev/other'),
      new URL('https://api.molecule.dev/api/egress-relay'),
    ),
  ]
  const statusTexts = [200, 201, 204, 404, 429, 502, 599].map((s) => statusTextFor(s))
  const cleanedHeaders = Object.fromEntries(
    upstreamHeaders(
      new Headers({
        'x-relay-status': '200',
        'x-relay-error': '0',
        'access-control-allow-origin': '*',
        'content-type': 'application/json',
        'x-custom': 'keep',
      }),
    ).entries(),
  )

  const missingUrlErr = await (async () => {
    try {
      await createRelayClient({ relayUrl: '', credential: 'a:b' }).get('https://ex.test/1')
    } catch (e) {
      return { kind: e.kind, code: e.code, message: e.message }
    }
  })()
  const missingCredErr = await (async () => {
    try {
      await createRelayClient({ relayUrl: 'https://relay.test/r', credential: '' }).get(
        'https://ex.test/1',
      )
    } catch (e) {
      return { kind: e.kind, code: e.code, message: e.message }
    }
  })()

  const calls = []
  const responses = [
    new Response(JSON.stringify({ created: true }), {
      status: 200,
      headers: { 'x-relay-status': '201', 'content-type': 'application/json', 'x-upstream': 'yes' },
    }),
    new Response('', {
      status: 200,
      headers: { 'x-relay-status': '302', location: 'https://other.test/final' },
    }),
    new Response(JSON.stringify({ ok: 'redirected' }), {
      status: 200,
      headers: { 'x-relay-status': '200', 'content-type': 'application/json' },
    }),
    new Response(JSON.stringify({ error: 'Host blocked by egress policy' }), {
      status: 403,
      headers: { 'x-relay-error': '1', 'content-type': 'application/json' },
    }),
    new Response('bad gateway', { status: 502 }),
    new Response('ok', { status: 200 }),
    new Response(JSON.stringify({ direct: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
    new Response('', {
      status: 200,
      headers: { 'x-relay-status': '301', location: 'https://a.test/2' },
    }),
    new Response('', {
      status: 200,
      headers: { 'x-relay-status': '301', location: 'https://a.test/3' },
    }),
  ]
  const fakeFetch = async (input, init = {}) => {
    const h = {}
    new Headers(init.headers ?? {}).forEach((v, k) => {
      h[k.toLowerCase()] = v
    })
    calls.push({
      url: String(input),
      method: init.method ?? 'GET',
      headers: h,
      body: typeof init.body === 'string' ? init.body : null,
    })
    return responses.shift()
  }

  const client = createRelayClient({
    relayUrl: 'https://relay.test/api/egress-relay',
    credential: 'proj_1:secret_mac',
    fetch: fakeFetch,
    maxRedirects: 1,
    bypass: (u) => u.hostname === 'bypass.local',
  })

  const postRes = await client.post(
    'https://upstream.test/items',
    { name: 'A' },
    {
      params: { q: 'hello world' },
      headers: { Authorization: 'Bearer tok', 'X-Trace': '1' },
    },
  )
  const redirRes = await client.post(
    'https://origin1.test/start',
    { a: 1 },
    {
      headers: { Authorization: 'Bearer secret', 'X-Keep': 'yes' },
    },
  )
  const refusedErr = await (async () => {
    try {
      await client.get('https://blocked.test')
    } catch (e) {
      return { kind: e.kind, code: e.code, status: e.status, message: e.message }
    }
  })()
  const unavailErr = await (async () => {
    try {
      await client.get('https://down.test')
    } catch (e) {
      return { kind: e.kind, code: e.code, status: e.status, message: e.message }
    }
  })()
  const protoErr = await (async () => {
    try {
      await client.get('https://badproto.test')
    } catch (e) {
      return { kind: e.kind, code: e.code, status: e.status, message: e.message }
    }
  })()
  const bypassRes = await client.get('https://bypass.local/health')
  const tooManyErr = await (async () => {
    try {
      await client.get('https://a.test/1')
    } catch (e) {
      return { kind: e.kind, code: e.code, message: e.message }
    }
  })()

  console.log(
    JSON.stringify(
      normalize({
        authChecks,
        endpointChecks,
        statusTexts,
        cleanedHeaders,
        missingUrlErr,
        missingCredErr,
        postRes: {
          status: postRes.status,
          statusText: postRes.statusText,
          data: postRes.data,
          headers: postRes.headers,
        },
        redirRes: { status: redirRes.status, data: redirRes.data },
        refusedErr,
        unavailErr,
        protoErr,
        bypassRes: { status: bypassRes.status, data: bypassRes.data },
        tooManyErr,
        calls,
      }),
    ),
  )
} else if (kind === 'staging-docker-compose') {
  const versionChecks = [
    parseComposeVersion('Docker Compose version v2.24.5'),
    parseComposeVersion('2.23.9'),
    parseComposeVersion('nope'),
  ]
  const sufficientChecks = [
    isComposeVersionSufficient({ major: 2, minor: 24 }),
    isComposeVersionSufficient({ major: 2, minor: 23 }),
    isComposeVersionSufficient({ major: 3, minor: 0 }),
  ]
  const portChecks = [
    fallbackPort(4001, 'feat-login'),
    fallbackPort(5174, 'feat-login'),
    fallbackPort(5433, 'fix-billing'),
  ]
  const healthChecks = [
    [
      isContainerHealthy({ Service: 'api', State: 'running', Health: 'healthy' }),
      containerStatus({ Service: 'api', State: 'running', Health: 'healthy' }),
    ],
    [
      isContainerHealthy({ Service: 'api', State: 'running', Health: 'starting' }),
      containerStatus({ Service: 'api', State: 'running', Health: 'starting' }),
    ],
    [
      isContainerHealthy({ Service: 'api', State: 'running', Health: '' }),
      containerStatus({ Service: 'api', State: 'running', Health: '' }),
    ],
    [isContainerHealthy(undefined), containerStatus(undefined)],
  ]

  const env = {
    slug: 'feat-auth',
    branch: 'feat/auth',
    type: 'staging',
    name: 'staging-feat-auth',
    createdAt: '2026-12-01T00:00:00Z',
    driver: 'docker-compose',
  }
  const composeYaml = generateComposeFile(env, { apiPort: 4010, appPort: 5180, dbPort: 5440 })
  const artifacts = generateApiDeploymentArtifacts({
    runtimeDirectory: 'api',
    runtimePaths: ['api/dist', 'app/dist'],
    runtimeCommand: ['node', 'dist/server.js'],
    buildPackages: ['libvips-dev'],
    runtimePackages: ['libvips42'],
    port: 8080,
  })
  const appDockerfile = generateAppDockerfile({ VITE_API_URL: 'http://localhost:4010/api' })
  const nginxConf = generateNginxConf()

  const errCases = {}
  try {
    generateApiDeploymentArtifacts({ nodeImage: 'bad image!' })
  } catch (e) {
    errCases.badImage = e.message
  }
  try {
    generateApiDeploymentArtifacts({ port: 70000 })
  } catch (e) {
    errCases.badPort = e.message
  }
  try {
    generateApiDeploymentArtifacts({ runtimePaths: ['../escape'] })
  } catch (e) {
    errCases.badPath = e.message
  }
  try {
    generateApiDeploymentArtifacts({ buildPackages: ['BAD_PKG'] })
  } catch (e) {
    errCases.badPkg = e.message
  }
  try {
    await composeStaging.logs(env, { projectPath: '/tmp' }, { follow: true })
  } catch (e) {
    errCases.followLogs = e.message
  }

  const dir = mkdtempSync(join(tmpdir(), 'stage-ref-'))
  let listed = []
  try {
    mkdirSync(join(dir, '.molecule', 'staging'), { recursive: true })
    writeFileSync(
      join(dir, '.molecule', 'staging', 'docker-compose.staging-feat-auth.yml'),
      composeYaml,
    )
    writeFileSync(
      join(dir, '.molecule', 'staging', 'docker-compose.staging-hand-edited.yml'),
      'services:\n  api: {}\n',
    )
    listed = (await composeStaging.list({ projectPath: dir })).sort((a, b) =>
      a.slug.localeCompare(b.slug),
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }

  console.log(
    JSON.stringify(
      normalize({
        versionChecks,
        sufficientChecks,
        portChecks,
        healthChecks,
        composeYaml,
        artifacts,
        appDockerfile,
        nginxConf,
        errCases,
        listed,
      }),
    ),
  )
} else if (kind === 'testing') {
  const user = createUserFixture({
    id: 'u1',
    username: 'alice',
    email: 'alice@ex.com',
    name: 'Alice',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  })
  const device = createDeviceFixture({
    id: 'd1',
    userId: 'u1',
    platform: 'ios',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  })
  const session = createSessionFixture({
    userId: 'u1',
    deviceId: 'd1',
    token: 'tok',
    expiresAt: '2026-01-08T00:00:00.000Z',
  })
  const many = createMany((i) => ({ idx: i }), 3)

  const spy = createSpy((a, b) => a + b)
  const spyRes = spy(2, 3)
  const throwSpy = createSpy(() => {
    throw new Error('kaboom')
  })
  try {
    throwSpy('x')
  } catch {}

  const caught = await expectThrows(() => {
    throw new TypeError('bad type')
  }, TypeError)
  let noThrowErr = ''
  try {
    await expectThrows(() => 123)
  } catch (e) {
    noThrowErr = e.message
  }
  let waitTimeoutErr = ''
  try {
    await waitFor(() => false, { timeout: 10, interval: 5 })
  } catch (e) {
    waitTimeoutErr = e.message
  }

  const cache = createMockCache()
  await cache.set('k1', 'v1', { tags: ['t1'] })
  await cache.setMany(
    [
      ['k2', 2],
      ['k3', 3],
    ],
    { tags: ['t1', 't2'] },
  )
  const cacheGetMany = Object.fromEntries(await cache.getMany(['k1', 'k2', 'missing']))
  const cacheOrSet = await cache.getOrSet('k4', async () => 'computed')
  const cacheOrSet2 = await cache.getOrSet('k4', async () => 'ignored')
  await cache.invalidateTag('t1')
  const cacheAfterInv = {
    k1: await cache.has('k1'),
    k2: await cache.has('k2'),
    k4: await cache.has('k4'),
  }

  const db = createMockDatabase()
  db.setQueryResult({ rows: [{ kind: 'default' }], rowCount: 1 })
  db.setQueryResultOnce({ rows: [{ kind: 'first' }], rowCount: 1 })
  const q1 = await db.query('SELECT 1', [1])
  const conn = await db.connect()
  const q2 = await conn.query('SELECT 2')
  const dbStats = db.stats()

  const email = createMockEmail()
  const send1 = await email.sendMail({ to: ['a@b.com', { address: 'c@d.com' }], subject: 'Hi' })
  email.failNext(new Error('smtp down'))
  let emailErr = ''
  try {
    await email.sendMail({ to: 'x@y.com', subject: 'Fail' })
  } catch (e) {
    emailErr = e.message
  }

  const logger = createMockLogger()
  logger.info('started', { port: 3000 })
  logger.error('failed', 'reason')

  const queue = createMockQueue()
  const q = queue.queue('jobs')
  const msgId = await q.send({ id: 'm1', body: { task: 'email' } })
  const batchIds = await q.sendBatch([{ id: 'm2', body: 'two' }])
  const sizeBefore = await q.size()
  const received = await q.receive({ maxMessages: 1 })
  await received[0].ack()
  const sizeAfterAck = await q.size()
  const queuesList = await queue.listQueues()

  console.log(
    JSON.stringify(
      normalize({
        user,
        device,
        session,
        many,
        spyRes,
        spyCalls: spy.calls,
        spyCount: spy.callCount,
        throwSpyCount: throwSpy.callCount,
        caughtMsg: caught.message,
        noThrowErr,
        waitTimeoutErr,
        cacheGetMany,
        cacheOrSet,
        cacheOrSet2,
        cacheAfterInv,
        q1,
        q2,
        dbQueries: db.queries,
        dbStats,
        send1Accepted: send1.accepted,
        send1Response: send1.response,
        emailSentCount: email.sentMessages.length,
        emailErr,
        loggerLevel: logger.getLevel(),
        errorLogsCount: logger.getLogsByLevel('error').length,
        logMessages: logger.logs.map((l) => [l.level, l.message, l.args]),
        msgId,
        batchIds,
        sizeBefore,
        receivedFirst: { id: received[0].id, body: received[0].body },
        sizeAfterAck,
        queuesList,
      }),
    ),
  )
} else if (kind === 'mock-server') {
  const seed = seedFromPath('personal-finance', '/accounts')
  const rng = createSeededRandom(seed)
  const rngSeq = [
    rng(),
    rng(),
    rng(),
    randomDollars(rng, 1, 5000),
    seededUUID(rng),
    recentDate(rng),
    futureDate(rng),
  ]

  const schema = {
    type: 'ZodObject',
    shape: {
      email: { type: 'ZodString' },
      amount: { type: 'ZodNumber' },
      status: { type: 'ZodEnum', enumValues: ['open', 'closed'] },
      active: { type: 'ZodBoolean' },
      tags: { type: 'ZodArray', elementType: { type: 'ZodString' }, constraints: { min: 2 } },
      note: { type: 'ZodDefault', defaultValue: 'default-note' },
    },
  }
  const generatedRecords = generateRecords(schema, 2, 'store', '/orders')

  const dir = mkdtempSync(join(tmpdir(), 'mock-ref-'))
  try {
    writeFileSync(
      join(dir, 'products.json'),
      JSON.stringify([
        { id: 'p1', name: 'Mug', price: 1200 },
        { id: 'p2', name: 'Hat', price: 2500 },
      ]),
    )
    writeFileSync(
      join(dir, 'cart.json'),
      JSON.stringify([{ id: 'c1', quantity: 2, product: { id: 'p1', price: 1200 } }]),
    )
    writeFileSync(
      join(dir, 'reports.json'),
      JSON.stringify({
        summary: { total: 42 },
      }),
    )

    const fixtureSet = generateFixtures(dir, 'online-store')
    const serialized = serializeFixtureSet(fixtureSet)
    const routes = compileFixtureRoutes(fixtureSet.endpoints.entries())
    const matchedSingle = matchFixtureRoute(routes, 'GET', '/api/products/p%201/')

    const server = await createMockServer({
      appType: 'online-store',
      fixturesPath: dir,
      port: 0,
      logging: false,
    })
    const base = `http://${server.host}:${server.port}`
    const fetchJson = async (method, path, headers = {}) => {
      const res = await fetch(`${base}${path}`, { method, headers })
      const text = await res.text()
      return {
        status: res.status,
        unmatched: res.headers.get('x-mock-unmatched'),
        invalidState: res.headers.get('x-mock-invalid-state'),
        body: text ? JSON.parse(text) : null,
      }
    }

    const rHealth = await fetchJson('GET', '/health')
    const rList = await fetchJson('GET', '/api/products')
    const rCart = await fetchJson('GET', '/api/cart')
    const rReport = await fetchJson('GET', '/api/reports/summary')
    const rEmpty = await fetchJson('GET', '/api/products?_state=empty')
    const rInvalid = await fetchJson('GET', '/api/products?_state=bogus')
    const rUnmatched = await fetchJson('GET', '/api/does-not-exist')

    server.setState('GET /products', { state: 'error', statusCode: 503 })
    const rOverride = await fetchJson('GET', '/api/products?_state=success')
    server.clearState('GET /products')
    server.setDefaultState('unauthorized')
    const rDefaultUnauth = await fetchJson('GET', '/api/products')
    const rPerReqWins = await fetchJson('GET', '/api/products?_state=success')
    await server.close()

    console.log(
      JSON.stringify(
        normalize({
          seed,
          rngSeq,
          generatedRecords,
          serializedKeys: serialized.endpoints.map(([k]) => k).sort(),
          matchedSingle: matchedSingle
            ? { key: matchedSingle.route.key, params: matchedSingle.params }
            : null,
          parseStates: ['success', 'empty', 'error', 'unauthorized', 'other'].map(parseState),
          unmatchedDelete: unmatchedFixtureResponse('DELETE', undefined),
          rHealth,
          rList,
          rCart,
          rReport,
          rEmpty,
          rInvalid,
          rUnmatched,
          rOverride,
          rDefaultUnauth,
          rPerReqWins,
        }),
      ),
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
