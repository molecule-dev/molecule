import { randomBytes } from 'node:crypto'
import * as db from '@molecule/api-database'
const kind = process.argv[2]
const impl = await import('@molecule/api-database-' + kind)
const table = 'case_' + randomBytes(8).toString('hex')
const url = process.env['MOLECULE_TEST_' + kind.toUpperCase() + '_URL']
if (kind !== 'sqlite' && !['localhost', '127.0.0.1'].includes(new URL(url).hostname))
  throw new Error('Loopback service required.')
const pool = impl.createPool(kind === 'sqlite' ? { path: ':memory:' } : { connectionString: url })
const flags = [db.hasPool(), db.hasStore()]
db.setPool(pool)
db.setStore(impl.createStore(pool))
flags.push(db.hasPool(), db.hasStore())
const operations = []
const run = async (method, ...args) => {
  const op = { method, args }
  try {
    op.result = await db[method](table, ...args)
  } catch (e) {
    op.error = e.message
  }
  operations.push(op)
}
try {
  await db.query(
    'CREATE TABLE ' +
      table +
      ' (id VARCHAR(64) PRIMARY KEY, title VARCHAR(120), qty INTEGER, note VARCHAR(64))',
  )
  for (const [id, title, qty, note] of [
    ['a', 'ALPHA', 3, null],
    ['b', 'Alpha_%', 2, 'x'],
    ['c', 'beta', 1, 'y'],
  ])
    await run('create', { id, title, qty, note })
  await run('findById', 'b')
  await run('findById', 'missing')
  await run('findOne', [{ field: 'qty', operator: '=', value: 2 }])
  await run('count')
  const orderBy = [{ field: 'id', direction: 'desc' }]
  for (const [operator, value] of [
    ['=', 1],
    ['!=', 1],
    ['>=', 2],
    ['<', 2],
    ['<=', 2],
    ['>', 2],
    ['in', [1, 3]],
    ['not_in', [2]],
    ['in', []],
    ['not_in', []],
    ['is_null', null],
    ['is_not_null', null],
    ['like', 'al%'],
    ['ilike', '_['],
    ['ilike', '_%'],
    ['ilike', 'alp'],
  ]) {
    const field = operator.startsWith('is_') ? 'note' : operator.includes('like') ? 'title' : 'qty'
    await run('findMany', { where: [{ field, operator, value }], orderBy, select: ['id', 'title'] })
  }
  await run('findMany', { orderBy, offset: 1, limit: 1 })
  await run('updateById', 'b', { qty: 7 })
  await run('updateById', 'c', {})
  await run('updateMany', [{ field: 'qty', operator: '>', value: 2 }], { note: 'updated' })
  await run('count', [{ field: 'note', operator: '=', value: 'updated' }])
  await run('updateMany', [], { qty: 99 })
  await run('deleteMany', [])
  await run('findMany', { where: [{ field: 'qty', operator: 'equals', value: 1 }] })
  await run('findMany', { where: [{ field: 'qty', operator: 'in', value: 1 }] })
  await run('findMany', { where: [{ field: 'qty', operator: '=', value: [1] }] })
  await run('findMany', { select: ['bad field'] })
  await run('findMany', { filters: [] })
  await run('deleteById', 'a')
  await run('deleteMany', [{ field: 'qty', operator: '>', value: 1 }])
  await run('findMany', { orderBy })
  console.log(JSON.stringify({ flags, operations }))
} finally {
  try {
    await pool.query('DROP TABLE IF EXISTS ' + table)
  } finally {
    await pool.end()
  }
}
