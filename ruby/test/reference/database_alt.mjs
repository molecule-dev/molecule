import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { bond } from '@molecule/api-bond'
import * as db from '@molecule/api-database'
import * as d1 from '@molecule/api-database-d1'
import * as duckdb from '@molecule/api-database-duckdb'
import * as motherduck from '@molecule/api-database-motherduck'
import * as pglite from '@molecule/api-database-pglite'
import * as remote from '@molecule/api-database-remote'

const noop = () => {}
bond('logger', { trace: noop, debug: noop, info: noop, warn: noop, error: noop })

const out = {}

async function catchErr(fn) {
  try {
    await fn()
    return null
  } catch (e) {
    return {
      message: e instanceof Error ? e.message : String(e),
      code: e?.code ?? null,
      name: e?.name ?? null,
      sql: e?.sql ?? null,
      statusCode: e?.statusCode ?? null,
      errorKey: e?.errorKey ?? null,
      feature: e?.feature ?? null,
      detail: e?.detail ?? null,
      source: e?.source ?? null,
    }
  }
}

// 1. @molecule/api-database-d1
{
  function fakeD1(rows = [], meta = undefined) {
    const calls = []
    const database = {
      prepare(sql) {
        const call = { sql, values: [] }
        const stmt = {
          bind(...values) {
            call.values = values
            return stmt
          },
          async all() {
            calls.push(call)
            return { results: rows, meta }
          },
          async run() {
            calls.push(call)
            return { meta }
          },
        }
        return stmt
      },
    }
    return { database, calls }
  }

  const missingBinding = await catchErr(() => d1.createPool({ database: null }))

  const f1 = fakeD1([{ answer: 42 }], { changes: 1 })
  const p1 = d1.createPool({ database: f1.database })
  const q1 = await p1.query(
    "INSERT INTO t VALUES ('$2?', $1, $2, $3) /* $9 */ RETURNING id AS [name$1]",
    [42, true, { k: 1 }],
  )

  const f2 = fakeD1([{ n: 1 }, { n: 2 }], { changes: 0 })
  const q2 = await d1.createPool({ database: f2.database }).query('SELECT n FROM t')

  const f3 = fakeD1([], { changes: 3 })
  const q3 = await d1.createPool({ database: f3.database }).query('DELETE FROM t')

  const hasTransaction = typeof p1.transaction === 'function'
  db.setPool(p1)
  const txError = await catchErr(() => db.withTransaction(async () => 'never'))

  const errDb = {
    prepare() {
      return {
        bind() {
          return this
        },
        async all() {
          throw new Error('datatype mismatch')
        },
      }
    },
  }
  const secret = 'secret-val'
  const annotatedErr = await catchErr(() =>
    d1
      .createPool({ database: errDb })
      .query('INSERT INTO "comments" ("id", "body") VALUES ($1, $2)', [7, secret]),
  )

  const frozenErr = Object.freeze(
    Object.assign(new Error('driver msg'), { code: 'SQLITE_CONSTRAINT_UNIQUE' }),
  )
  const frozenResult = await catchErr(() =>
    d1
      .createPool({
        database: {
          prepare() {
            throw frozenErr
          },
        },
      })
      .query('SELECT $1', ['x']),
  )

  const fStore = fakeD1([{ id: 'a', name: 'row', count: 2 }])
  const store = d1.createProvider({ database: fStore.database })
  const foundById = await store.findById('widgets', 'a')
  await store.findOne('widgets', [{ field: 'name', operator: 'ilike', value: '100%_\\' }])
  await store.findMany('widgets', {
    select: ['id', 'name'],
    where: [
      { field: 'id', operator: 'in', value: [] },
      { field: 'name', operator: 'not_in', value: [] },
    ],
    orderBy: [{ field: 'name', direction: 'desc' }],
    limit: 5,
    offset: 2,
  })
  const cnt = await store.count('widgets', [{ field: 'deleted_at', operator: 'is_null' }])
  await store.updateById('widgets', 'a', { name: 'updated' })
  await store.deleteById('widgets', 'a')
  const emptyDelErr = await catchErr(() => store.deleteMany('widgets', []))

  out.d1 = {
    sqlCapabilities: d1.sqlCapabilities,
    missingBinding: missingBinding.message,
    q1,
    q1Calls: f1.calls,
    q2,
    q3,
    hasTransaction,
    txError: txError.message,
    annotatedErr: { message: annotatedErr.message, sql: annotatedErr.sql },
    frozenResult: { message: frozenResult.message, code: frozenResult.code },
    foundById,
    cnt,
    storeCalls: fStore.calls,
    emptyDelErr: emptyDelErr.message,
  }
}

// 2. @molecule/api-database-duckdb
{
  const ddlInputs = [
    "CREATE TABLE items (id UUID PRIMARY KEY, meta JSONB, note TEXT DEFAULT 'jsonb'); -- jsonb",
    'CREATE INDEX idx_items ON items USING gin (meta) WHERE meta IS NOT NULL;',
    'CREATE UNIQUE INDEX idx_email ON users USING btree (email, tenant_id) WHERE deleted_at IS NULL;',
    'CREATE INDEX idx_plain ON items USING hash (id);',
  ]
  const ddlTranslated = ddlInputs.map((sql) => duckdb.translateDdlToDuckdb(sql))
  const fkRefusal = await catchErr(() =>
    duckdb.translateDdlToDuckdb(
      'CREATE TABLE c (id UUID, p_id UUID REFERENCES p(id) ON DELETE CASCADE);',
      { source: '0001_c.sql' },
    ),
  )
  const idxOptRefusal = await catchErr(() =>
    duckdb.translateDdlToDuckdb('CREATE INDEX i ON t (a) WITH (fillfactor = 70) WHERE a > 0;'),
  )

  const coerced = [
    null,
    undefined,
    true,
    false,
    42,
    'hi',
    new Date('2026-01-02T03:04:05.678Z'),
    { a: 1 },
    [1, 2],
  ].map((v) => duckdb.coerceDuckdbParam(v))
  const blobParam = duckdb.coerceDuckdbParam(new Uint8Array([1, 2, 255]))
  const badParamErr = await catchErr(() => duckdb.coerceDuckdbParam(Symbol('x')))

  const normalizedRows = duckdb.normalizeDuckdbRows([
    {
      small: 42n,
      maxSafe: 9007199254740991n,
      huge: 9007199254740993n,
      negHuge: -9007199254740993n,
    },
  ])
  const jsonParsed = duckdb.parseJsonColumns(
    [
      { id: '1', meta: '{"x":true}', bad: 'not-json', other: '{"keep":1}' },
      { id: '2', meta: null, bad: null, other: null },
    ],
    new Set(['meta', 'bad']),
  )

  const idempotencyChecks = [
    'Catalog Error: Table with name "users" already exists!',
    'Catalog Error: Index with name "idx_1" already exists! — in: CREATE INDEX ...',
    'Syntax Error: syntax error at or near "already exists"',
  ].map((msg) => duckdb.isIdempotencyError(new Error(msg)))

  const prevMem = process.env.DUCKDB_MEMORY_LIMIT
  const prevThr = process.env.DUCKDB_THREADS
  const prevPath = process.env.DUCKDB_PATH
  delete process.env.DUCKDB_MEMORY_LIMIT
  delete process.env.DUCKDB_THREADS
  delete process.env.DUCKDB_PATH
  const defaultOpts = duckdb.instanceOptionsFor()
  const customOpts = duckdb.instanceOptionsFor({
    memoryLimit: '512MB',
    threads: 2,
    readOnly: true,
    config: { threads: '8' },
  })
  const defaultPath = duckdb.choosePath()
  const customPath = duckdb.choosePath({ path: ':memory:' })
  if (prevMem !== undefined) process.env.DUCKDB_MEMORY_LIMIT = prevMem
  if (prevThr !== undefined) process.env.DUCKDB_THREADS = prevThr
  if (prevPath !== undefined) process.env.DUCKDB_PATH = prevPath

  const lock = new duckdb.ConnectionLock()
  const rel = await lock.acquire('connect()', 100)
  const lockBusy = { locked: lock.isLocked, waiting: lock.waiting }
  const lockTimeout = await catchErr(() => lock.acquire('query', 10))
  rel()
  const lockFree = { locked: lock.isLocked, waiting: lock.waiting }

  const storeCalls = []
  const fakePool = {
    async query(sql, values) {
      storeCalls.push({ sql, values: values ?? null })
      if (sql.includes('information_schema.columns')) {
        return { rows: [{ column_name: 'meta' }], rowCount: 1 }
      }
      return { rows: [{ id: '1', meta: '{"k":"v"}', count: 3 }], rowCount: 1 }
    },
    async connect() {
      return { query: this.query, release: () => {} }
    },
    async end() {},
  }
  const store = duckdb.createStore(fakePool)
  const byId = await store.findById('docs', '1')
  const cnt = await store.count('docs', [{ field: 'title', operator: 'like', value: '%hi%' }])
  const updated = await store.updateById('docs', '1', {})
  const badOpErr = await catchErr(() =>
    store.findOne('docs', [{ field: 'id', operator: 'EQ', value: 1 }]),
  )

  out.duckdb = {
    sqlCapabilities: duckdb.sqlCapabilities,
    constants: {
      MEMORY_PATH: duckdb.MEMORY_PATH,
      DEFAULT_DUCKDB_PATH: duckdb.DEFAULT_DUCKDB_PATH,
      DEFAULT_MEMORY_LIMIT: duckdb.DEFAULT_MEMORY_LIMIT,
      DEFAULT_THREADS: duckdb.DEFAULT_THREADS,
      MIGRATION_LEDGER: duckdb.MIGRATION_LEDGER,
    },
    secrets: duckdb.databaseDuckdbSecretDefinitions,
    ddlInputs,
    ddlTranslated,
    fkRefusal: {
      message: fkRefusal.message,
      feature: fkRefusal.feature,
      detail: fkRefusal.detail,
      source: fkRefusal.source,
    },
    idxOptRefusal: idxOptRefusal.message,
    coerced,
    blobBytes: Array.from(blobParam.bytes),
    badParamErr: badParamErr.message,
    normalizedRows,
    jsonParsed,
    idempotencyChecks,
    defaultOpts,
    customOpts,
    defaultPath,
    customPath,
    lockBusy,
    lockTimeout: lockTimeout.message,
    lockFree,
    byId,
    cnt,
    updated,
    storeCalls,
    badOpErr: badOpErr.message,
  }
}

// 3. @molecule/api-database-motherduck
{
  const prevTok = process.env.MOTHERDUCK_TOKEN
  const prevLow = process.env.motherduck_token
  const prevDb = process.env.MOTHERDUCK_DATABASE
  delete process.env.MOTHERDUCK_TOKEN
  delete process.env.motherduck_token
  delete process.env.MOTHERDUCK_DATABASE

  const defaultConn = motherduck.chooseConnectionString()
  const configConn = motherduck.chooseConnectionString({ connectionString: 'md:analytics' })
  process.env.MOTHERDUCK_DATABASE = 'md:from_env'
  const envConn = motherduck.chooseConnectionString()
  delete process.env.MOTHERDUCK_DATABASE

  const tokNone = motherduck.resolveToken()
  const tokDirect = motherduck.resolveToken({ token: 'tok_123' })
  process.env.CUSTOM_MD_TOK = 'tok_custom'
  const tokEnv = motherduck.resolveToken({ tokenEnv: 'CUSTOM_MD_TOK' })
  delete process.env.CUSTOM_MD_TOK

  const pool = motherduck.createPool()
  const missingTokenErr = await catchErr(() => pool.query('SELECT 1'))

  if (prevTok !== undefined) process.env.MOTHERDUCK_TOKEN = prevTok
  if (prevLow !== undefined) process.env.motherduck_token = prevLow
  if (prevDb !== undefined) process.env.MOTHERDUCK_DATABASE = prevDb

  out.motherduck = {
    sqlCapabilities: motherduck.sqlCapabilities,
    defaultTokenEnv: motherduck.DEFAULT_TOKEN_ENV,
    secrets: motherduck.databaseMotherduckSecretDefinitions,
    defaultConn,
    configConn,
    envConn,
    tokNone: tokNone ?? null,
    tokDirect,
    tokEnv,
    missingTokenErr: {
      message: missingTokenErr.message,
      statusCode: missingTokenErr.statusCode,
      errorKey: missingTokenErr.errorKey,
    },
  }
}

// 4. @molecule/api-database-pglite
{
  const prevDir = process.env.PGLITE_DATA_DIR
  delete process.env.PGLITE_DATA_DIR
  const defaultDir = pglite.chooseDataDir()
  const memDir = pglite.chooseDataDir({ dataDir: 'memory://' })
  process.env.PGLITE_DATA_DIR = '/tmp/pg'
  const envDir = pglite.chooseDataDir()
  if (prevDir !== undefined) process.env.PGLITE_DATA_DIR = prevDir
  else delete process.env.PGLITE_DATA_DIR

  const idempotency = [
    Object.assign(new Error('dup'), { code: '42P07' }),
    Object.assign(new Error('multiple primary keys for table "t" are not allowed'), {
      code: '42P16',
    }),
    Object.assign(new Error('invalid table definition'), { code: '42P16' }),
    Object.assign(new Error('syntax'), { code: '42601' }),
    new Error('relation "x" already exists'),
    new Error('permission denied'),
  ].map((e) => pglite.isIdempotencyError(e))

  const lock = new pglite.ConnectionLock()
  const rel = await lock.acquire('transaction()', 100)
  const lockTimeout = await catchErr(() => lock.acquire('query', 10))
  rel()

  const storeCalls = []
  const fakePgPool = {
    async query(sql, values) {
      storeCalls.push({ sql, values: values ?? null })
      if (sql.includes("column_name = 'id'")) return { rows: [{ '?column?': 1 }], rowCount: 1 }
      if (sql.includes("data_type IN ('json', 'jsonb')")) {
        return { rows: [{ column_name: 'items' }], rowCount: 1 }
      }
      if (values?.[0] === 'not-a-uuid') {
        throw Object.assign(new Error('invalid input syntax for type uuid: "not-a-uuid"'), {
          code: '22P02',
        })
      }
      return { rows: [{ id: '11111111-1111-1111-1111-111111111111', count: '5' }], rowCount: 1 }
    },
    async connect() {
      return { query: this.query, release: () => {} }
    },
    async end() {},
  }
  const pgStore = pglite.createStore(fakePgPool)
  const invalidUuidFind = await pgStore.findById('invoices', 'not-a-uuid')
  const invalidUuidDel = await pgStore.deleteById('invoices', 'not-a-uuid')
  await pgStore.create('invoices', {
    id: '11111111-1111-1111-1111-111111111111',
    items: [{ qty: 2 }],
  })
  await pgStore.findMany('invoices', {
    where: [
      { field: 'status', operator: 'in', value: ['open', 'paid'] },
      { field: 'tag', operator: 'not_in', value: ['spam'] },
      { field: 'note', operator: 'ilike', value: '50%_off' },
    ],
    limit: 10,
  })
  const pgCount = await pgStore.count('invoices')
  await pgStore.updateMany('invoices', [{ field: 'status', operator: '=', value: 'open' }], {
    items: [{ qty: 3 }],
  })

  out.pglite = {
    sqlCapabilities: pglite.sqlCapabilities,
    constants: {
      MEMORY_DATA_DIR: pglite.MEMORY_DATA_DIR,
      DEFAULT_NODE_DATA_DIR: pglite.DEFAULT_NODE_DATA_DIR,
      MIGRATION_LEDGER: pglite.MIGRATION_LEDGER,
    },
    secrets: pglite.databasePgliteSecretDefinitions,
    defaultDir,
    memDir,
    envDir,
    idempotency,
    lockTimeout: lockTimeout.message,
    invalidUuidFind,
    invalidUuidDel,
    pgCount,
    storeCalls,
  }
}

// 5. @molecule/api-database-remote
{
  const sqlSamples = [
    'SELECT * FROM users',
    '  -- comment\n/* block */ WITH x AS (SELECT 1) SELECT * FROM x',
    'EXPLAIN SELECT 1',
    'PRAGMA table_info(users)',
    'INSERT INTO users VALUES (1)',
    '/* sneaky */ DELETE FROM users',
    'DROP TABLE users',
    'CREATE TABLE x (id INT)',
    'SET statement_timeout = 1',
    '   -- only comment',
    '',
  ]
  const mutating = sqlSamples.map((s) => remote.isMutating(s))

  const publicResolver = async (host) => {
    if (host === 'db.public.test') return [{ address: '93.184.216.34', family: 4 }]
    if (host === 'v6.public.test')
      return [{ address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 }]
    if (host === 'local.test') return [{ address: '127.0.0.1', family: 4 }]
    if (host === 'mixed.test') {
      return [
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.5', family: 4 },
      ]
    }
    throw new Error('ENOTFOUND')
  }

  const targetCases = [
    ['postgresql://u:p@db.public.test:5432/app?sslmode=require', 'postgresql', {}],
    ['postgresql://u:p@db.public.test:5432/app?sslmode=verify-full', 'postgresql', {}],
    ['postgresql://u:p@v6.public.test:5432/app', 'postgresql', {}],
    ['mysql://u:p@db.public.test:3306/app?ssl=true', 'mysql', {}],
    ['postgresql://u:p@local.test:5432/app', 'postgresql', {}],
    ['postgresql://u:p@local.test:5432/app', 'postgresql', { allowPrivateNetworks: true }],
    ['postgresql://u:p@mixed.test:5432/app', 'postgresql', {}],
    ['postgresql://u:p@missing.test:5432/app', 'postgresql', {}],
    ['socket:///var/run/postgresql/app', 'postgresql', {}],
    ['postgresql://u:p@a.com,b.com/app', 'postgresql', {}],
    ['postgresql://u:p@db.public.test/app?sslkey=/etc/passwd', 'postgresql', {}],
    ['postgresql://u:p@db.public.test/app?sslmode=require&sslmode=disable', 'postgresql', {}],
    ['not a url', 'postgresql', {}],
  ]
  const targetResults = []
  for (const [url, engine, opts] of targetCases) {
    try {
      const res = await remote.serverTarget(url, engine, { ...opts, resolve: publicResolver })
      targetResults.push({
        ok: true,
        connectionString: res.connectionString,
        hasSsl: Boolean(res.ssl),
        rejectUnauthorized: res.ssl?.rejectUnauthorized ?? null,
      })
    } catch (e) {
      targetResults.push({ ok: false, code: e.code, message: e.message })
    }
  }

  const tmpRoot = mkdtempSync(join(tmpdir(), 'mol-remote-'))
  mkdirSync(join(tmpRoot, 'sub'), { recursive: true })
  writeFileSync(join(tmpRoot, 'sub', 'app.db'), '')
  const sqliteChecks = [
    [':memory:', []],
    [join(tmpRoot, 'sub', 'app.db'), []],
    [join(tmpRoot, 'sub', 'app.db'), [tmpRoot]],
    [join(tmpRoot, '..', 'escape.db'), [tmpRoot]],
  ].map(([p, roots]) => {
    try {
      return { ok: true, path: remote.sqliteFileWithin(p, roots) }
    } catch (e) {
      return { ok: false, code: e.code, message: e.message }
    }
  })
  rmSync(tmpRoot, { recursive: true, force: true })

  // Fake sqlite client lifecycle
  const sqliteDb = await remote.connectRemote(
    { url: ':memory:', type: 'sqlite', readonly: true },
    {
      sqliteFactory() {
        return {
          prepare(sql) {
            if (sql.includes('sqlite_master') && sql.includes('AND name = ?')) {
              return {
                reader: true,
                all(name) {
                  return name === 'users' ? [{ name: 'users' }] : []
                },
                columns: () => [{ name: 'name', type: 'TEXT' }],
              }
            }
            if (sql.includes('sqlite_master')) {
              return {
                reader: true,
                all: () => [
                  { name: 'sqlite_sequence', type: 'table' },
                  { name: 'users', type: 'table' },
                  { name: 'active_users', type: 'view' },
                ],
                columns: () => [{ name: 'name' }, { name: 'type' }],
              }
            }
            if (sql.includes('PRAGMA table_info')) {
              return {
                reader: true,
                all: () => [
                  { name: 'id', type: 'INTEGER', notnull: 1, pk: 1, dflt_value: null },
                  { name: 'email', type: 'TEXT', notnull: 0, pk: 0, dflt_value: "''" },
                ],
                columns: () => [],
              }
            }
            if (sql.includes('PRAGMA index_list')) {
              return {
                reader: true,
                all: () => [{ name: 'idx_email', unique: 1 }],
                columns: () => [],
              }
            }
            if (sql.includes('PRAGMA index_info')) {
              return { reader: true, all: () => [{ name: 'email' }], columns: () => [] }
            }
            if (sql.includes('PRAGMA foreign_key_list')) {
              return {
                reader: true,
                all: () => [{ id: 0, table: 'orgs', from: 'org_id', to: 'id' }],
                columns: () => [],
              }
            }
            return {
              reader: true,
              all: () => [{ id: 1 }, { id: 2 }, { id: 3 }],
              columns: () => [{ name: 'id', type: 'INTEGER' }],
            }
          },
          close() {},
        }
      },
    },
  )
  const schemas = await sqliteDb.listSchemas()
  const tables = await sqliteDb.listTables()
  const described = await sqliteDb.describeTable('main', 'users')
  const missingTable = await catchErr(() => sqliteDb.describeTable('main', 'nope'))
  const capped = await sqliteDb.runQuery('SELECT id FROM users', [], { maxRows: 2 })
  delete capped.executionTimeMs
  const readonlyErr = await catchErr(() => sqliteDb.runQuery('DELETE FROM users'))
  await sqliteDb.disconnect()
  const afterDisconnect = await catchErr(() => sqliteDb.listSchemas())

  out.remote = {
    sqlSamples,
    mutating,
    targetResults,
    sqliteChecks,
    parseMysqlDb: [
      remote.parseMysqlDatabase('mysql://u:p@host:3306/my%20db'),
      remote.parseMysqlDatabase('mysql://u:p@host:3306/'),
    ],
    quoteIdentifier: remote.quoteIdentifier('a"b'),
    schemas,
    tables,
    described,
    missingTable: { code: missingTable.code, message: missingTable.message },
    capped,
    readonlyErr: { code: readonlyErr.code, message: readonlyErr.message },
    afterDisconnect: { code: afterDisconnect.code, message: afterDisconnect.message },
  }
}

console.log(JSON.stringify(out))
