import { createProvider, parseCSV, formatCSV, formatExcel } from '@molecule/api-import-export-csv'
import { setStore } from '@molecule/api-database'
const calls = []
const rows = [
  { a: '=1+1', b: 2, c: 'x,y' },
  { a: '-3.5', b: null, c: '<tag>&"' },
  { a: '-test', b: true, c: 'a\nb' },
  { a: '@cmd', b: '\tvalue', c: '+text' },
]
setStore({
  async create(table, row) {
    calls.push([table, row])
    if (row.value === 'duplicate') throw Error('duplicate key')
    if (row.value === 'bad') throw Error('invalid data')
  },
  async findMany(table, options) {
    calls.push([table, options])
    return rows
  },
})
const tests = []
for (const [text, delimiter] of [
  ['\uFEFFa,b\r\n1,2\r3,4\n\n,\n5', ','],
  ['a;b\n"a""b";"line\r\nx"\na;b;c', ';'],
  ['a,b\nx,"open', ','],
  ['a|b\n"é|☀"|好', '|'],
  ['', ','],
]) {
  const data = parseCSV(text, delimiter)
  tests.push({
    text,
    delimiter,
    data,
    csv: formatCSV(data, undefined, delimiter),
    excel: formatExcel(data),
  })
}
const provider = createProvider({ delimiter: ';', defaultBatchSize: 2, maxExportRows: 9 })
const imports = []
for (const [type, data, skipDuplicates] of [
  ['CSV', 'v;title\n1;ok\nskip;no\nduplicate;dup\nbad;error\n2;ok', true],
  ['JSON', [1, 'skip', 'duplicate', 'bad', { v: 'ok' }], false],
]) {
  const progress = []
  const result = await provider['import' + type](
    'items',
    type === 'CSV' ? Buffer.from(data) : data,
    {
      mapping: { v: 'value' },
      skipDuplicates,
      validateRow: (r) => r.value !== 'skip',
      onProgress: (p) => progress.push(p),
    },
  )
  const status = await provider.getJobStatus(result.jobId)
  imports.push({ type, data, skipDuplicates, result, status, progress, calls: calls.splice(0) })
}
const errors = []
for (const cfg of [{ maxImportBytes: 2 }, { maxImportRows: 1 }]) {
  try {
    await createProvider(cfg).importCSV('items', Buffer.from('x\na\nb'))
  } catch (e) {
    errors.push(e.message)
  }
}
const query = {
  columns: ['c', 'b', 'a'],
  orderBy: [{ field: 'b', direction: 'desc' }],
  limit: 15,
  filters: ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'notIn', 'like', 'unknown'].map(
    (operator) => ({ field: 'b', operator, value: 1 }),
  ),
}
const csv = (await provider.exportCSV('items', query)).toString()
const excel = (await provider.exportExcel('items', query)).toString()
const json = await provider.exportJSON('items')
const missing = await provider.getJobStatus('missing')
console.log(JSON.stringify({ tests, imports, errors, query, csv, excel, json, missing, calls }))
