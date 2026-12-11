import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [modules, operation, prefix, nativeId, publishedId] = process.argv.slice(2)
const endpoint = process.env.MOLECULE_TEST_POSTGRESQL_URL
assert.ok(endpoint && new URL(endpoint).pathname.startsWith('/rust-'))
assert.match(prefix, /^rust-reporting-[a-f0-9]{16}$/u)
const load = (name) => import(pathToFileURL(join(modules, '@molecule', name, 'dist', 'index.js')))
const { setPool } = await load('api-database')
const { createPool } = await load('api-database-postgresql')
const { createProvider } = await load('api-reporting-database')
const pool = createPool({ connectionString: endpoint, max: 2 })
setPool(pool)
const provider = createProvider({ tablePrefix: prefix })
const now = new Date('2026-01-05T09:30:00.000Z')
const schedule = {
  query: {
    table: `${prefix.replaceAll('-', '_')}_sales`,
    measures: [{ field: '*', function: 'count', alias: 'orders' }],
  },
  format: 'csv',
  schedule: '30 9 * * 1',
  recipients: ['rust-reporting@example.test'],
}

try {
  if (operation === 'create') {
    const [native] = await provider.listSchedules()
    assert.equal(native.id, nativeId)
    assert.equal(native.name, 'rust-native-report')
    assert.ok(native.createdAt)
    assert.equal(native.lastRunAt, null)
    assert.deepEqual(native.query, schedule.query)
    const id = await provider.schedule({ ...schedule, name: 'rust-published-report' })
    const result = await provider.runDueReports(
      (delivery) => {
        assert.equal(delivery.schedule.id, nativeId)
        assert.equal(delivery.format, 'csv')
        assert.deepEqual(delivery.recipients, schedule.recipients)
        assert.equal(delivery.data.toString(), 'orders\n2')
      },
      { now, isDue: (item) => item.id === nativeId },
    )
    assert.deepEqual(result, { delivered: [nativeId], skipped: [id], failed: [] })
    process.stdout.write(id)
  } else {
    assert.equal(operation, 'observe')
    const schedules = await provider.listSchedules()
    assert.equal(schedules.length, 2)
    for (const id of [nativeId, publishedId]) {
      const item = schedules.find((row) => row.id === id)
      assert.ok(item?.createdAt)
      assert.equal(item.lastRunAt, now.toISOString())
    }
    const result = await provider.runDueReports(() => assert.fail('duplicate delivery'), { now })
    assert.deepEqual(result.delivered, [])
    assert.deepEqual(result.failed, [])
    assert.deepEqual(new Set(result.skipped), new Set([nativeId, publishedId]))
    await provider.cancelSchedule(nativeId)
    assert.deepEqual(
      (await provider.listSchedules()).map((item) => item.id),
      [publishedId],
    )
  }
} finally {
  await pool.end()
}
