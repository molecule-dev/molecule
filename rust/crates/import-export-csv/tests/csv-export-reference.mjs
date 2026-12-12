import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'

async function checkPublishedContract() {
  const csvEntry = pathToFileURL(process.argv[2])
  const postgresEntry = pathToFileURL(process.argv[3])
  const { createProvider, formatCSV, formatExcel, parseCSV } = await import(csvEntry)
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

    const progress = []
    const source = Buffer.from(
      '\uFEFFid;display;note\r\nrust-csv-first;"hello & <one>";"=2+2"\r\nrust-csv-second;"two; phrases";"one\r\ntwo"\r\nrust-skip;skip;ignored\r\nrust-csv-first;duplicate;ignored\r\n',
    )
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(source.subarray(0, 2))
        controller.enqueue(source.subarray(2))
        controller.close()
      },
    })
    const imported = await csv.importCSV(table, stream, {
      mapping: { display: 'label' },
      batchSize: 2,
      skipDuplicates: true,
      validateRow: (row) => row.id !== 'rust-skip',
      onProgress: (value) => progress.push(value),
    })
    assert.deepEqual([imported.totalRows, imported.importedRows, imported.skippedRows], [4, 2, 2])
    assert.deepEqual(imported.errors, [])
    assert.deepEqual(progress, [
      { processed: 2, total: 4, percentage: 50 },
      { processed: 4, total: 4, percentage: 100 },
    ])
    assert.deepEqual(await csv.getJobStatus(imported.jobId), {
      jobId: imported.jobId,
      status: 'completed',
      result: imported,
    })
    const unknown = randomUUID()
    assert.deepEqual(await csv.getJobStatus(unknown), { jobId: unknown, status: 'pending' })
    const csvRows = await csv.exportJSON(table, {
      filters: [{ field: 'id', operator: 'like', value: 'rust-csv-%' }],
      orderBy: [{ field: 'id', direction: 'asc' }],
      columns: ['label', 'note'],
    })
    assert.deepEqual(csvRows, [
      { label: 'hello & <one>', note: '=2+2' },
      { label: 'two; phrases', note: 'one\r\ntwo' },
    ])
    const json = await csv.importJSON(table, [
      { id: 'rust-json-first', label: 'Rust JSON', score: 3 },
      { id: 'rust-json-first', label: 'Rust duplicate', score: 4 },
    ])
    assert.deepEqual([json.totalRows, json.importedRows, json.skippedRows], [2, 1, 1])
    assert.equal(json.errors[0].row, 2)
    assert.deepEqual(await csv.getJobStatus(json.jobId), {
      jobId: json.jobId,
      status: 'completed',
      result: json,
    })
    assert.deepEqual(parseCSV('\uFEFFkey;label\r\nrust-empty\r\n', ';'), [
      { key: 'rust-empty', label: '' },
    ])
    assert.deepEqual(parseCSV('\uFEFF\uFEFFkey;label\r\nrust-empty\r\n', ';'), [
      { '\uFEFFkey': 'rust-empty', label: '' },
    ])
    const formatRows = [{ id: 'rust-one', label: '=2+2' }]
    assert.equal(formatCSV(formatRows, ['label', 'id'], ';'), "label;id\n'=2+2;rust-one")
    assert.ok(
      formatExcel(formatRows, ['label', 'id']).includes(
        '<Row><Cell><Data ss:Type="String">label</Data></Cell><Cell><Data ss:Type="String">id</Data></Cell></Row>',
      ),
    )
    const small = createProvider({ maxImportRows: 1 })
    await assert.rejects(
      small.importCSV(table, Buffer.from('id\nrust-limited-1\nrust-limited-2')),
      /more than 1 rows/,
    )
    assert.equal(
      (await pool.query(`SELECT id FROM "${table}" WHERE id LIKE $1`, ['rust-limited-%'])).rowCount,
      0,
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
  await checkPublishedContract()
  process.stdout.write('Published CSV import and export contracts passed\n')
} catch (error) {
  const frame = error instanceof Error && error.stack?.match(/csv-export-reference\.mjs:\d+/)?.[0]
  process.stderr.write(`Published CSV contract failed${frame ? ` at ${frame}` : ''}.\n`)
  process.exitCode = 1
}
