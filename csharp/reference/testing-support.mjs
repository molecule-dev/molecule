import { text as readStdin } from 'node:stream/consumers'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const input = JSON.parse((await readStdin(process.stdin)) || '{}')

if (input.mode === 'testing') {
  const testing = await import('@molecule/api-testing')

  // Database mock: FIFO onceQueue then persistent fallback then reset
  const db = testing.createMockDatabase()
  const defRes = await db.query('SELECT 0')
  db.setQueryResult({ rows: [{ kind: 'persistent' }], rowCount: 1 })
  db.setQueryResultOnce({ rows: [{ kind: 'once1' }], rowCount: 1 })
  db.setQueryResultOnce({ rows: [{ kind: 'once2' }], rowCount: 1 })
  const conn = await db.connect()
  const tx = await db.transaction()
  const q1 = await db.query('SELECT 1', [1])
  const q2 = await conn.query('SELECT 2', [2])
  const q3 = await tx.query('SELECT 3')
  const q4 = await db.query('SELECT 4')
  const stats = db.stats()
  const recordedCount = db.queries.length
  db.reset()
  const afterReset = await db.query('SELECT 5')

  // Cache mock: tags, getMany, deleteMany, getOrSet
  const cache = testing.createMockCache()
  await cache.set('a', { v: 1 }, { tags: ['t1'] })
  await cache.set('b', { v: 2 }, { tags: ['t1', 't2'] })
  const hasA = await cache.has('a')
  const many = Object.fromEntries((await cache.getMany(['a', 'b', 'missing'])).entries())
  await cache.invalidateTag('t1')
  const hasAfterInv = [await cache.has('a'), await cache.has('b')]
  let factoryCalls = 0
  const gos1 = await cache.getOrSet('c', async () => {
    factoryCalls++
    return 'computed'
  })
  const gos2 = await cache.getOrSet('c', async () => {
    factoryCalls++
    return 'again'
  })
  const delCount = await cache.deleteMany(['c', 'missing'])

  // Email mock: sendMail, failNext once
  const email = testing.createMockEmail()
  const send1 = await email.sendMail({
    from: 'a@b.com',
    to: ['x@y.com', { address: 'z@y.com' }],
    subject: 'Hi',
    text: 'Body',
  })
  email.failNext(new Error('SMTP down'))
  let failMsg = null
  try {
    await email.sendMail({ from: 'a@b.com', to: 'x@y.com', subject: 'Fail' })
  } catch (e) {
    failMsg = e.message
  }
  const send2 = await email.sendMail({ from: 'a@b.com', to: 'after@y.com', subject: 'Recovered' })

  // Logger mock
  const logger = testing.createMockLogger()
  logger.info('hello', { a: 1 })
  logger.warn('careful')
  logger.error('bad')
  const loggerSummary = {
    total: logger.logs.length,
    warnCount: logger.getLogsByLevel('warn').length,
    level: logger.getLevel(),
  }

  // Queue mock
  const queueProv = testing.createMockQueue()
  const q = queueProv.queue('jobs')
  const id1 = await q.send({ id: 'm1', body: { n: 1 } })
  const idsBatch = await q.sendBatch([
    { id: 'm2', body: { n: 2 } },
    { id: 'm3', body: { n: 3 } },
  ])
  const sizeBefore = await q.size()
  const recv = await q.receive({ maxMessages: 2 })
  await recv[0].ack()
  const sizeAfterAck = await q.size()
  const queuesList = await queueProv.listQueues()
  await q.purge()
  const sizeAfterPurge = await q.size()

  // Helpers: spy records even on throw, expectThrows, deferred, waitFor timeout
  const spy = testing.createSpy((x) => {
    if (x === 'boom') throw new Error('spy-boom')
    return x * 2
  })
  const spyOk = spy(21)
  let spyThrew = false
  try {
    spy('boom')
  } catch {
    spyThrew = true
  }
  const spyCount = spy.callCount
  const def = testing.createDeferred()
  def.resolve(42)
  const defVal = await def.promise

  let waitForErr = null
  try {
    await testing.waitFor(() => false, { timeout: 20, interval: 5 })
  } catch (e) {
    waitForErr = e.message
  }

  let noThrowErr = null
  try {
    await testing.expectThrows(() => {})
  } catch (e) {
    noThrowErr = e.message
  }

  const user = testing.createUserFixture({
    id: 'u1',
    username: 'alice',
    email: 'alice@example.com',
    name: 'Alice',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  })
  const manyItems = testing.createMany((i) => i + 1, 4)

  console.log(
    JSON.stringify({
      db: { defRes, q1, q2, q3, q4, stats, recordedCount, afterReset },
      cache: { hasA, many, hasAfterInv, gos1, gos2, factoryCalls, delCount },
      email: {
        accepted: send1.accepted,
        rejected: send1.rejected,
        response: send1.response,
        failMsg,
        sentCount: email.sentMessages.length,
        secondAccepted: send2.accepted,
      },
      loggerSummary,
      queue: {
        id1,
        idsBatch,
        sizeBefore,
        recvIds: recv.map((r) => r.id),
        sizeAfterAck,
        queuesList,
        sizeAfterPurge,
      },
      helpers: { spyOk, spyThrew, spyCount, defVal, waitForErr, noThrowErr, user, manyItems },
    }),
  )
} else if (input.mode === 'mock-server') {
  const ms = await import('@molecule/api-mock-server')

  // Deterministic PRNG & seed helpers
  const seed = ms.seedFromPath('demo-app', '/items')
  const rng = ms.createSeededRandom(seed)
  const seq = [rng(), rng(), rng()]
  const rng2 = ms.createSeededRandom(12345)
  const helpers = {
    fixtureNow: ms.FIXTURE_NOW.toISOString(),
    seed,
    seq,
    randInt: ms.randomInt(rng2, 10, 50),
    randDollars: ms.randomDollars(rng2, 5, 25),
    recent: ms.recentDate(rng2, 30),
    future: ms.futureDate(rng2, 60),
    uuid: ms.seededUUID(rng2),
  }

  // States
  const states = {
    postSuccess: ms.getStatusCode(ms.DEFAULT_STATES.success, 'POST'),
    deleteSuccess: ms.getStatusCode(ms.DEFAULT_STATES.success, 'DELETE'),
    getSuccess: ms.getStatusCode(ms.DEFAULT_STATES.success, 'GET'),
    errStatus: ms.getStatusCode(ms.DEFAULT_STATES.error, 'GET'),
    unauthStatus: ms.getStatusCode(ms.DEFAULT_STATES.unauthorized, 'GET'),
    parsedUnknown: ms.parseState('nonsense'),
    parsedEmpty: ms.parseState(' EMPTY '),
  }

  // Fixture directory loading + live HTTP server
  const dir = mkdtempSync(join(tmpdir(), 'mol-ms-ref-'))
  try {
    writeFileSync(
      join(dir, 'items.json'),
      JSON.stringify([
        { id: '1', name: 'Alpha' },
        { id: '2', name: 'Beta' },
      ]),
    )
    writeFileSync(join(dir, 'reports.json'), JSON.stringify({ summary: { total: 2 } }))

    const set = ms.generateFixtures(dir, 'demo-app')
    const serialized = ms.serializeFixtureSet(set)
    const routes = ms.compileFixtureRoutes(set.endpoints.entries())
    const matched = ms.matchFixtureRoute(routes, 'GET', '/api/items/42')
    const unmatchedGet = ms.unmatchedFixtureResponse('GET', { state: 'success' })
    const unmatchedDel = ms.unmatchedFixtureResponse('DELETE', { state: 'success' })
    const unmatchedErr = ms.unmatchedFixtureResponse('GET', { state: 'error' })

    const server = await ms.createMockServer({
      appType: 'demo-app',
      fixturesPath: dir,
      port: 0,
      logging: false,
    })
    try {
      const base = `http://${server.host}:${server.port}`
      const getJson = async (path, init) => {
        const res = await fetch(base + path, init)
        const text = await res.text()
        return {
          status: res.status,
          cors: res.headers.get('access-control-allow-origin'),
          unmatched: res.headers.get('x-mock-unmatched'),
          invalidState: res.headers.get('x-mock-invalid-state'),
          body: text ? JSON.parse(text) : null,
        }
      }

      const health = await getJson('/health')
      const list = await getJson('/api/items')
      const empty = await getJson('/api/items?_state=empty')
      const errHeader = await getJson('/api/items', {
        headers: { 'X-Mock-State': 'error', 'X-Mock-Status': '503' },
      })
      const typoState = await getJson('/api/items?_state=bogus')
      const report = await getJson('/api/reports/summary')
      const unmatched = await getJson('/api/does-not-exist')
      const del = await getJson('/api/items/1', { method: 'DELETE' })

      server.setState('GET /items', { state: 'unauthorized' })
      const overrideUnauth = await getJson('/api/items')
      server.clearState('GET /items')
      server.setDefaultState('empty')
      const defaultEmpty = await getJson('/api/items')

      console.log(
        JSON.stringify({
          maxDelay: ms.MAX_MOCK_DELAY_MS,
          helpers,
          states,
          serializedKeys: serialized.endpoints.map(([k]) => k).sort(),
          matchedParams: matched?.params ?? null,
          unmatchedGet,
          unmatchedDel,
          unmatchedErr,
          http: {
            health,
            list,
            empty,
            errHeader,
            typoState,
            report,
            unmatched,
            del,
            overrideUnauth,
            defaultEmpty,
          },
        }),
      )
    } finally {
      await server.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
