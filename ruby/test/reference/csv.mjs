import * as db from '@molecule/api-database'
import * as sqlite from '@molecule/api-database-sqlite'
import { createProvider, formatCSV, formatExcel, parseCSV } from '@molecule/api-import-export-csv'
const ddl = 'CREATE TABLE samples (id TEXT PRIMARY KEY, title TEXT, points INTEGER)'
const pool = sqlite.createPool({ path: ':memory:' })
db.setPool(pool)
db.setStore(sqlite.createStore(pool))
await db.query(ddl)
const input =
  '\uFEFFid,heading,points\r\na,"two, words",1\r\nb,"two ""lines""\nnext",4\nc,skip,7\ra,duplicate,9\n\n,,\nd,é,5'
const rows = [
  { id: 'e', title: '=SUM(A1)', points: -3 },
  { id: 'f', title: '+10', points: 10 },
]
const query = {
  filters: [{ field: 'points', operator: 'gte', value: 1 }],
  columns: ['title', 'points'],
  orderBy: [{ field: 'points', direction: 'desc' }],
  limit: 10,
}
const p = createProvider({ maxExportRows: 3 })
const progress = []
const imported = await p.importCSV('samples', Buffer.from(input), {
  mapping: { heading: 'title' },
  batchSize: 2,
  validateRow: (r) => r.title !== 'skip',
  skipDuplicates: true,
  onProgress: (v) => progress.push(v),
})
const extra = await p.importJSON('samples', rows)
const status = await p.getJobStatus(imported.jobId)
const pending = await p.getJobStatus('missing')
const csv = (await p.exportCSV('samples', query)).toString()
const xml = (await p.exportExcel('samples', query)).toString()
const json = await p.exportJSON('samples', query)
const limits = []
for (const options of [{ maxImportRows: 1 }, { maxImportBytes: 4 }]) {
  try {
    await createProvider(options).importCSV('samples', Buffer.from(input))
  } catch (e) {
    limits.push(e.message)
  }
}
const formats = [
  [],
  rows,
  [{ a: '-3.1', b: '-aaa', c: '@hello', d: '<>&"', e: '\rtest', f: '\ttest', g: null, h: false }],
].map((r) => [r, formatCSV(r, undefined, ';'), formatExcel(r)])
const parsed = parseCSV(input)
console.log(
  JSON.stringify({
    input,
    rows,
    query,
    ddl,
    progress,
    imported,
    extra,
    status,
    pending,
    csv,
    xml,
    json,
    limits,
    formats,
    parsed,
  }),
)
await db.end()
