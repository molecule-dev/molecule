import { pathToFileURL } from 'node:url'

const {
  createUserFixture,
  createDeviceFixture,
  createSessionFixture,
  createMany,
  createMockDatabase,
} = await import(pathToFileURL(process.argv[2]).href)
const times = { createdAt: '2026-12-08T15:40:00.000Z', updatedAt: '2026-12-08T15:40:01.127Z' }
const user = createUserFixture({
  id: 'c0000000-0000-4000-8000-000000000001',
  username: 'rust-user',
  email: 'rust-user@example.test',
  name: 'Rust Fixture',
  ...times,
})
const device = createDeviceFixture({
  id: 'c0000000-0000-4000-8000-000000000002',
  userId: user.id,
  ...times,
})
const session = createSessionFixture({
  userId: user.id,
  deviceId: device.id,
  token: 'rust-fixture-session',
  expiresAt: '2026-12-15T15:40:00.000Z',
})
const milliseconds = [
  createUserFixture().createdAt,
  createDeviceFixture().updatedAt,
  createSessionFixture().expiresAt,
].map((time) => /\.\d{3}Z$/.test(time))
const pool = createMockDatabase()
const result = (value) => ({ rows: [{ value }], rowCount: 1 })
pool.setQueryResult(result(9))
pool.setQueryResultOnce(result(1))
pool.setQueryResultOnce(result(2))
const connection = await pool.connect()
const transaction = await pool.transaction()
const results = [
  await pool.query('SELECT rust_pool', ['rust-first']),
  await connection.query('SELECT rust_connection', []),
  await transaction.query('SELECT rust_transaction', []),
  await pool.query('SELECT rust_fallback', []),
]
const queries = [...pool.queries]
connection.release()
await transaction.commit()
await pool.end()
const afterClosing = await pool.query('SELECT rust_after_end', [])
const stats = pool.stats()
pool.reset()
const afterReset = await pool.query('SELECT rust_empty', [])
process.stdout.write(
  JSON.stringify({
    user,
    device,
    session,
    milliseconds,
    batch: createMany((i) => i * 2, 3),
    results,
    queries,
    afterClosing,
    stats,
    afterReset,
  }),
)
