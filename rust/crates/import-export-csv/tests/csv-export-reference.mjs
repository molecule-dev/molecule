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
      `CREATE TABLE "${table}" (id TEXT PRIMARY KEY, label TEXT, score BIGINT, note TEXT)`,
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
    assert.ok(sheet.includes('<Data ss:Type="String">-7</Data>'))
    assert.equal((await csv.exportJSON(table, query))[0].score, '-7')

    await pool.query(`INSERT INTO "${table}" (id, label, score) VALUES ($1, $2, $3)`, [
      'rust-large',
      '-recorded',
      '9007199254740993',
    ])
    const precise = {
      columns: ['score'],
      filters: [{ field: 'id', operator: 'eq', value: 'rust-large' }],
    }
    assert.equal((await csv.exportJSON(table, precise))[0].score, '9007199254740993')
    assert.equal((await csv.exportCSV(table, precise)).toString(), 'score\n9007199254740993')
    assert.ok(
      (await csv.exportExcel(table, precise))
        .toString()
        .includes('<Data ss:Type="String">9007199254740993</Data>'),
    )
    const apostrophe = createProvider({ delimiter: "'" })
    assert.equal(
      (await apostrophe.exportCSV(table, { ...precise, columns: ['label', 'score'] })).toString(),
      "label'score\n\"'-recorded\"'9007199254740993",
    )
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
