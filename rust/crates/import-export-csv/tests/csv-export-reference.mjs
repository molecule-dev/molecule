import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'

async function checkProjectionOrder() {
  const csvEntry = pathToFileURL(process.argv[2])
  const postgresEntry = pathToFileURL(process.argv[3])
  const { createProvider } = await import(csvEntry)
  const { setPool, setStore } = await import(new URL('../../api-database/dist/index.js', csvEntry))
  const { createPool, createStore } = await import(postgresEntry)
  const connectionString = process.env.MOLECULE_TEST_POSTGRESQL_URL
  assert.ok(new URL(connectionString).pathname.startsWith('/rust-'))
  const pool = createPool({ connectionString })
  const table = `rust_csv_order_${randomUUID().replaceAll('-', '')}`
  let created = false
  try {
    setPool(pool)
    setStore(createStore(pool))
    await pool.query(
      `CREATE TABLE "${table}" (id TEXT PRIMARY KEY, label TEXT, score INTEGER, note TEXT)`,
    )
    created = true
    await pool.query(`INSERT INTO "${table}" (id, label, score, note) VALUES ($1,$2,$3,$4)`, [
      'rust-third',
      'Number',
      -7,
      '-7.25',
    ])
    const csv = createProvider({ delimiter: ';' })
    const query = { orderBy: [{ field: 'score', direction: 'asc' }], limit: 1 }
    assert.equal(
      (await csv.exportCSV(table, query)).toString(),
      'id;label;score;note\nrust-third;Number;-7;-7.25',
    )
    assert.equal(
      (await csv.exportCSV(table, { ...query, columns: ['score', 'label'] })).toString(),
      'score;label\n-7;Number',
    )
    const sheet = (await csv.exportExcel(table, query)).toString()
    const header = ['id', 'label', 'score', 'note']
      .map((name) => `<Cell><Data ss:Type="String">${name}</Data></Cell>`)
      .join('')
    assert.ok(sheet.includes(`<Row>${header}</Row>`))
  } finally {
    try {
      if (created) await pool.query(`DROP TABLE "${table}"`)
    } finally {
      await pool.end()
    }
  }
}

try {
  await checkProjectionOrder()
  process.stdout.write('Published CSV projection order passed\n')
} catch {
  process.stderr.write('Published CSV projection order failed\n')
  process.exitCode = 1
}
