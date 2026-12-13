import { text as readStdin } from 'node:stream/consumers'
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

// Silence console output from migrators so stdout contains only JSON.
const origLog = console.log
const origWarn = console.warn
const origError = console.error
console.log = () => {}
console.warn = () => {}
console.error = () => {}

const input = JSON.parse((await readStdin(process.stdin)) || '{}')

async function captureError(fn) {
  try {
    await fn()
    return null
  } catch (err) {
    return {
      name: err?.name ?? 'Error',
      message: err?.message ?? String(err),
      code: err?.code ?? null,
      statusCode: err?.statusCode ?? null,
      errorKey: err?.errorKey ?? null,
      feature: err?.feature ?? null,
      detail: err?.detail ?? null,
      source: err?.source ?? null,
    }
  }
}

function out(payload) {
  console.log = origLog
  console.warn = origWarn
  console.error = origError
  process.stdout.write(JSON.stringify(payload))
}

if (input.mode === 'duckdb') {
  const duckdb = await import('@molecule/api-database-duckdb')
  const coreDb = await import('@molecule/api-database')
  const workDir = mkdtempSync(join(tmpdir(), 'ref-duckdb-'))
  try {
    // 1. DDL translation & utilities
    const ddlCases = {
      preserveQuoted: duckdb.translateDdlToDuckdb(
        `SELECT '$1 ''::jsonb'' ;' AS "jsonb", $body$? ::jsonb; $2$body$, /* ::jsonb /* nested */ ::jsonb */ '$1'::JSONB -- $2 ::jsonb`,
      ),
      jsonbCol: duckdb.translateDdlToDuckdb('CREATE TABLE t (meta JSONB NOT NULL)'),
      dropGin: duckdb.translateDdlToDuckdb('CREATE INDEX ix ON t USING gin (col)'),
      dropBtree: duckdb.translateDdlToDuckdb('CREATE INDEX ix ON t USING btree (col)'),
      partialNonUnique: duckdb.translateDdlToDuckdb(
        'CREATE INDEX IF NOT EXISTS "idx" ON "addresses" ("userId") WHERE "isDefaultShipping" = TRUE;',
      ),
      partialUniqueSingle: duckdb.translateDdlToDuckdb(
        'CREATE UNIQUE INDEX IF NOT EXISTS "payment_methods_userId_default_idx"\n  ON "payment_methods" ("userId") WHERE "isDefault" = true;',
      ),
      partialUniqueMulti: duckdb.translateDdlToDuckdb(
        'CREATE UNIQUE INDEX "courses_org_slug_idx" ON "courses" ("org_id", "slug") WHERE "slug" IS NOT NULL;',
      ),
      allowedFk: duckdb.translateDdlToDuckdb(
        'CREATE TABLE b (a UUID REFERENCES a(id) ON DELETE NO ACTION ON UPDATE RESTRICT);',
      ),
      refusedFk: await captureError(() =>
        duckdb.translateDdlToDuckdb(
          'CREATE TABLE "comments" ("parentId" UUID REFERENCES "comments"("id") ON DELETE CASCADE);',
          { source: 'comments.sql' },
        ),
      ),
      refusedIndexOpts: await captureError(() =>
        duckdb.translateDdlToDuckdb('CREATE INDEX ix ON t (a) WITH (fillfactor = 70) WHERE a > 0;'),
      ),
    }

    const prevPath = process.env.DUCKDB_PATH
    const prevMem = process.env.DUCKDB_MEMORY_LIMIT
    const prevThreads = process.env.DUCKDB_THREADS
    delete process.env.DUCKDB_PATH
    delete process.env.DUCKDB_MEMORY_LIMIT
    delete process.env.DUCKDB_THREADS
    const configResolution = {
      defaultPath: duckdb.choosePath(),
      explicitPath: duckdb.choosePath({ path: ':memory:' }),
      defaultOptions: duckdb.instanceOptionsFor(),
      customOptions: duckdb.instanceOptionsFor({
        memoryLimit: '256MB',
        threads: 2,
        readOnly: true,
        config: { custom_key: 'val' },
      }),
    }
    if (prevPath !== undefined) process.env.DUCKDB_PATH = prevPath
    if (prevMem !== undefined) process.env.DUCKDB_MEMORY_LIMIT = prevMem
    if (prevThreads !== undefined) process.env.DUCKDB_THREADS = prevThreads

    // 2. Real pool operations
    const p = duckdb.createPool({ path: ':memory:', acquireTimeoutMillis: 120 })
    coreDb.setPool(p)
    const complexPlaceholder = (
      await p.query(
        `SELECT $2::INTEGER AS "$1?", '$1''?' AS literal, $tag$$8::INT ?$tag$ AS body,
           $1::VARCHAR AS first, /* $5 ? */ $2::INTEGER AS repeated -- $9 ?`,
        ['text', 42],
      )
    ).rows[0]
    const qMark = (await p.query('SELECT ? AS a, ? AS b', ['goose', 7])).rows[0]
    await p.query('CREATE TABLE counters (v INT)')
    const multiBoundErr = await captureError(() =>
      p.query('INSERT INTO counters VALUES (1); SELECT $1::INT', [2]),
    )
    const countersAfterReject = (await p.query('SELECT * FROM counters')).rows.length

    await p.query('CREATE TABLE multi (a INT)')
    const multiLast = (
      await p.query(
        'INSERT INTO multi VALUES (1); INSERT INTO multi VALUES (2); SELECT count(*) AS n FROM multi',
      )
    ).rows[0]

    await p.query('CREATE TABLE rc (a INT)')
    const rcInsert = (await p.query('INSERT INTO rc VALUES (1), (2)')).rowCount
    const rcUpdate = (await p.query('UPDATE rc SET a = 9 WHERE a = 1')).rowCount
    const rcDelete = (await p.query('DELETE FROM rc WHERE a = 9')).rowCount
    const rcReturning = await p.query('INSERT INTO rc VALUES (10), (20) RETURNING *')
    const rcSelect = (await p.query('SELECT * FROM rc')).rowCount

    await p.query('CREATE TABLE vals (id UUID, ts TIMESTAMPTZ, j JSON, bl BLOB, l INT[])')
    await p.query('INSERT INTO vals (id, ts, j, bl, l) VALUES (?, ?, ?, ?, ?)', [
      '0b6d3f1e-4c1a-4d6e-9a52-9e64bf0a1234',
      new Date('2026-10-24T06:00:00.000Z'),
      { k: 1 },
      new Uint8Array([1, 2, 3]),
      [4, 5],
    ])
    const valRow = (await p.query('SELECT ts, j, l FROM vals')).rows[0]
    const hugeInt = (await p.query('SELECT 170141183460469231731687303715884105727 AS v')).rows[0]
    const missingErr = await captureError(() => p.query('SELECT * FROM missing_table'))

    // Transactions & connect()
    await p.query('CREATE TABLE tx_tbl (v INT)')
    const tx1 = await p.transaction()
    await tx1.query('INSERT INTO tx_tbl VALUES (1)')
    await tx1.commit()
    const rollbackAfterCommitErr = await captureError(() => tx1.rollback())
    const queryAfterCommitErr = await captureError(() => tx1.query('SELECT 1'))

    const tx2 = await p.transaction()
    await tx2.query('INSERT INTO tx_tbl VALUES (2)')
    const timeoutErr = await captureError(() => p.query('SELECT 1'))
    await tx2.rollback()
    const txCountAfterRollback = (await p.query('SELECT count(*) AS n FROM tx_tbl')).rows[0].n

    await captureError(() =>
      coreDb.withTransaction(async () => {
        await p.query('INSERT INTO tx_tbl VALUES ($1)', [3])
        await coreDb.withTransaction(async () => {
          await p.query('INSERT INTO tx_tbl VALUES (?)', [4])
          throw new Error('cancel')
        })
      }),
    )
    const txCountAfterNestedRollback = (await p.query('SELECT count(*) AS n FROM tx_tbl')).rows[0].n

    const conn = await p.connect()
    await conn.query('BEGIN')
    await conn.query('INSERT INTO tx_tbl VALUES (99)')
    conn.release()
    const queryAfterReleaseErr = await captureError(() => conn.query('SELECT 1'))
    const txCountAfterConnRelease = (await p.query('SELECT count(*) AS n FROM tx_tbl')).rows[0].n

    // DataStore CRUD
    await p.query(`CREATE TABLE items (
      id UUID PRIMARY KEY,
      name VARCHAR NOT NULL,
      flag BOOLEAN NOT NULL DEFAULT false,
      meta JSON,
      score INTEGER,
      created_at TIMESTAMPTZ DEFAULT now()
    )`)
    const store = duckdb.createStore(p)
    const c1 = await store.create('items', {
      name: 'Duck',
      score: 3,
      flag: true,
      meta: { nested: [1, 2] },
    })
    const c2 = await store.create('items', { name: 'duckling', score: 1, flag: false })
    const c3 = await store.create('items', { name: 'GOOSE', score: 2, flag: true })
    const foundById = await store.findById('items', c1.data.id)
    const missById = await store.findById('items', '0b6d3f1e-4c1a-4d6e-9a52-9e64bf0a9999')
    const gt1 = (
      await store.findMany('items', { where: [{ field: 'score', operator: '>', value: 1 }] })
    ).length
    const inEmpty = (
      await store.findMany('items', { where: [{ field: 'score', operator: 'in', value: [] }] })
    ).length
    const notInEmpty = (
      await store.findMany('items', { where: [{ field: 'score', operator: 'not_in', value: [] }] })
    ).length
    const likeCount = (
      await store.findMany('items', {
        where: [{ field: 'name', operator: 'like', value: 'duck%' }],
      })
    ).length
    await store.create('items', { name: 'a%b', score: 0 })
    const ilikePctCount = (
      await store.findMany('items', { where: [{ field: 'name', operator: 'ilike', value: '%' }] })
    ).length
    const orderedScores = (
      await store.findMany('items', {
        orderBy: [{ field: 'score', direction: 'desc' }],
        limit: 2,
        offset: 1,
        select: ['score'],
      })
    ).map((r) => r.score)
    const emptyUpdate = await store.updateById('items', c1.data.id, {})
    const realUpdate = await store.updateById('items', c2.data.id, { name: 'updated-duckling' })
    const updateManyRes = await store.updateMany(
      'items',
      [{ field: 'score', operator: '=', value: 2 }],
      { flag: false },
    )
    const deleteByIdRes = await store.deleteById('items', c3.data.id)
    const storeErrors = {
      emptyUpdateMany: await captureError(() => store.updateMany('items', [], { name: 'x' })),
      emptyDeleteMany: await captureError(() => store.deleteMany('items', [])),
      badIdent: await captureError(() => store.findMany('items; DROP TABLE items')),
      listForScalar: await captureError(() =>
        store.findMany('items', { where: [{ field: 'name', operator: '=', value: ['a'] }] }),
      ),
      scalarForIn: await captureError(() =>
        store.findMany('items', { where: [{ field: 'name', operator: 'in', value: 'a' }] }),
      ),
      badOperator: await captureError(() =>
        store.findMany('items', { where: [{ field: 'name', operator: 'CONTAINS', value: 'x' }] }),
      ),
      missingTable: await captureError(() => store.findMany('missing_table')),
    }

    const statsBeforeEnd = p.stats()
    await p.end()
    await p.end()
    const queryAfterEndErr = await captureError(() => p.query('SELECT 1'))

    // File-backed migrations
    const migDir = join(workDir, 'migrations')
    const otherDir = join(workDir, 'other-migrations')
    mkdirSync(migDir, { recursive: true })
    mkdirSync(otherDir, { recursive: true })
    writeFileSync(
      join(migDir, '0001_pg.sql'),
      `CREATE TABLE pg (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), meta JSONB NOT NULL DEFAULT '{}'::jsonb, made_at TIMESTAMPTZ DEFAULT now());
       CREATE INDEX pg_meta_idx ON pg USING btree (meta);
       INSERT INTO pg (meta) VALUES ('{"ok":true}'::jsonb);`,
    )
    writeFileSync(join(migDir, '0002_wrapped.sql'), 'BEGIN; CREATE TABLE wrapped (x INT); COMMIT;')
    writeFileSync(join(otherDir, '0001_pg.sql'), 'CREATE TABLE other_t (x INT);')
    const dbFile = join(workDir, 'nested', 'app.duckdb')
    const fp = duckdb.createPool({ path: dbFile })
    await duckdb.applyMigrations(fp, migDir)
    await duckdb.applyMigrations(fp, migDir)
    await duckdb.applyMigrations(fp, otherDir, { namespace: 'other' })
    const ledgerFiles = (
      await fp.query(`SELECT file FROM "${duckdb.MIGRATION_LEDGER}" ORDER BY file`)
    ).rows.map((r) => r.file)
    const pgRowCount = (await fp.query('SELECT count(*) AS n FROM pg')).rows[0].n

    // Interior commit rejection
    const badDir = join(workDir, 'bad-mig')
    mkdirSync(badDir, { recursive: true })
    writeFileSync(
      join(badDir, '0001_broken.sql'),
      'BEGIN; CREATE TABLE partial (v INT); COMMIT; SELECT missing;',
    )
    const interiorCommitErr = await captureError(() => duckdb.applyMigrations(fp, badDir))
    const partialTables = (
      await fp.query(
        "SELECT table_name FROM information_schema.tables WHERE table_name = 'partial'",
      )
    ).rows.length
    await fp.end()

    out({
      sqlCapabilities: duckdb.sqlCapabilities,
      ddlCases,
      configResolution,
      pool: {
        complexPlaceholder,
        qMark,
        multiBoundErr,
        countersAfterReject,
        multiLast,
        rcInsert,
        rcUpdate,
        rcDelete,
        rcReturningCount: rcReturning.rowCount,
        rcSelect,
        valRow: {
          ts: new Date(valRow.ts).toISOString(),
          j: valRow.j,
          l: valRow.l,
        },
        hugeInt: hugeInt.v,
        missingErr,
        rollbackAfterCommitErr,
        queryAfterCommitErr,
        timeoutErr,
        txCountAfterRollback,
        txCountAfterNestedRollback,
        queryAfterReleaseErr,
        txCountAfterConnRelease,
        statsBeforeEnd,
        queryAfterEndErr,
        fileCreated: statSync(dbFile).size > 0,
      },
      store: {
        createdAffected: c1.affected,
        foundMeta: foundById.meta,
        missById,
        gt1,
        inEmpty,
        notInEmpty,
        likeCount,
        ilikePctCount,
        orderedScores,
        emptyUpdateAffected: emptyUpdate.affected,
        realUpdateName: realUpdate.data.name,
        updateManyAffected: updateManyRes.affected,
        deleteByIdAffected: deleteByIdRes.affected,
        storeErrors,
      },
      migrations: {
        ledgerFiles,
        pgRowCount,
        interiorCommitErr,
        partialTables,
      },
    })
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
} else if (input.mode === 'motherduck') {
  const md = await import('@molecule/api-database-motherduck')
  const duckdb = await import('@molecule/api-database-duckdb')

  const savedToken = process.env.MOTHERDUCK_TOKEN
  const savedLower = process.env.motherduck_token
  const savedDb = process.env.MOTHERDUCK_DATABASE
  const savedOther = process.env.OTHER_MD_TOKEN
  try {
    delete process.env.MOTHERDUCK_TOKEN
    delete process.env.motherduck_token
    delete process.env.MOTHERDUCK_DATABASE
    delete process.env.OTHER_MD_TOKEN

    const defaultConn = md.chooseConnectionString()
    process.env.MOTHERDUCK_DATABASE = 'md:from_env'
    const envConn = md.chooseConnectionString()
    const explicitConn = md.chooseConnectionString({
      connectionString: 'md:explicit?session_name=s',
    })
    delete process.env.MOTHERDUCK_DATABASE

    const unsetToken = md.resolveToken() ?? null
    process.env.MOTHERDUCK_TOKEN = 'tok-env'
    process.env.OTHER_MD_TOKEN = 'tok-other'
    const envToken = md.resolveToken()
    const customEnvToken = md.resolveToken({ tokenEnv: 'OTHER_MD_TOKEN' })
    const configToken = md.resolveToken({ token: 'tok-config' })

    delete process.env.MOTHERDUCK_TOKEN
    delete process.env.OTHER_MD_TOKEN
    const p = md.createPool()
    const statsIdle = p.stats()
    const missingTokenErr = await captureError(() => p.query('SELECT 1'))
    await p.end()
    const endedErr = await captureError(() => p.query('SELECT 1'))

    out({
      sqlCapabilities: md.sqlCapabilities,
      capabilitiesSameAsDuckdb: md.sqlCapabilities === duckdb.sqlCapabilities,
      defaultTokenEnv: md.DEFAULT_TOKEN_ENV,
      defaultPoolCreatedBeforeUse: md.defaultPoolCreated(),
      connectionStrings: { defaultConn, envConn, explicitConn },
      tokens: { unsetToken, envToken, customEnvToken, configToken },
      statsIdle,
      missingTokenErr,
      endedErr,
    })
  } finally {
    if (savedToken === undefined) delete process.env.MOTHERDUCK_TOKEN
    else process.env.MOTHERDUCK_TOKEN = savedToken
    if (savedLower === undefined) delete process.env.motherduck_token
    else process.env.motherduck_token = savedLower
    if (savedDb === undefined) delete process.env.MOTHERDUCK_DATABASE
    else process.env.MOTHERDUCK_DATABASE = savedDb
    if (savedOther === undefined) delete process.env.OTHER_MD_TOKEN
    else process.env.OTHER_MD_TOKEN = savedOther
  }
} else if (input.mode === 'pglite') {
  const pglite = await import('@molecule/api-database-pglite')
  const coreDb = await import('@molecule/api-database')
  const workDir = mkdtempSync(join(tmpdir(), 'ref-pglite-'))
  const pools = []
  const track = (cfg) => {
    const p = pglite.createPool(cfg)
    pools.push(p)
    return p
  }
  try {
    const prevDir = process.env.PGLITE_DATA_DIR
    delete process.env.PGLITE_DATA_DIR
    const dataDirResolution = {
      memoryConst: pglite.MEMORY_DATA_DIR,
      defaultNodeConst: pglite.DEFAULT_NODE_DATA_DIR,
      defaultChosen: pglite.chooseDataDir(),
      explicitChosen: pglite.chooseDataDir({ dataDir: 'memory://' }),
    }
    process.env.PGLITE_DATA_DIR = 'idb://from-env'
    dataDirResolution.envChosen = pglite.chooseDataDir()
    if (prevDir === undefined) delete process.env.PGLITE_DATA_DIR
    else process.env.PGLITE_DATA_DIR = prevDir

    // Isolation
    const a = track({ dataDir: 'memory://' })
    const b = track({ dataDir: 'memory://' })
    await a.query('CREATE TABLE only_in_a (v int)')
    const isolationErr = await captureError(() => b.query('SELECT * FROM only_in_a'))

    // Multi-statement & rowCount & int8AsString & parsers
    const multiRes = await a.query(
      'CREATE TABLE m (v int); INSERT INTO m VALUES (1), (2); SELECT v FROM m ORDER BY v',
    )
    const ddlRes = await a.query('CREATE TABLE n (v int)')
    const int8Default = (await a.query('SELECT 5::int8 AS small, COUNT(*) AS c FROM m')).rows[0]
    const int8NumPool = track({ dataDir: 'memory://', int8AsString: false })
    const int8Num = (await int8NumPool.query('SELECT 5::int8 AS small')).rows[0]
    const parserPool = track({
      dataDir: 'memory://',
      pgliteOptions: { parsers: { 1700: (v) => Number(v) } },
    })
    const parserRow = (await parserPool.query('SELECT 1.25::numeric AS n, 3::int8 AS b')).rows[0]

    // Persistence + shared instance across pools
    const persistDir = join(workDir, 'nested', 'db')
    const p1 = pglite.createPool({ dataDir: persistDir })
    await p1.query('CREATE TABLE kept (v text)')
    await p1.query('INSERT INTO kept VALUES ($1)', ['still here'])
    const resolvedDataDir = p1.dataDir
    const p2 = pglite.createPool({ dataDir: persistDir })
    const sharedCount = (await p2.query('SELECT COUNT(*) AS c FROM kept')).rows[0]
    await p1.end()
    const stillOpenAfterFirstEnd = (await p2.query('SELECT v FROM kept')).rows[0]
    await p2.end()
    const p3 = track({ dataDir: persistDir })
    const reopenedRow = (await p3.query('SELECT v FROM kept')).rows[0]

    // Lock, connect, transaction, withTransaction
    const lp = track({ dataDir: 'memory://', acquireTimeoutMillis: 60 })
    coreDb.setPool(lp)
    await lp.query('CREATE TABLE tx_t (v int)')
    const conn = await lp.connect()
    const statsLocked = lp.stats()
    const connectTimeoutErr = await captureError(() => lp.query('SELECT 1'))
    conn.release()
    const releasedConnErr = await captureError(() => conn.query('SELECT 1'))
    const statsIdle = lp.stats()

    const tx = await lp.transaction()
    await tx.query('INSERT INTO tx_t VALUES (1)')
    await tx.rollback()
    const commitAfterRollbackErr = await captureError(() => tx.commit())
    const queryAfterFinishErr = await captureError(() => tx.query('SELECT 1'))

    let nestedConnectErr = null
    await captureError(() =>
      coreDb.withTransaction(async () => {
        await lp.query('INSERT INTO tx_t VALUES ($1)', [5])
        nestedConnectErr = await captureError(() => lp.connect())
        throw new Error('abort')
      }),
    )
    const txRowsAfterAbort = (await lp.query('SELECT * FROM tx_t')).rows.length

    // Store CRUD + UUID 22P02 + JSONB
    await lp.exec(`
      CREATE TABLE items (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name TEXT NOT NULL,
        meta JSONB,
        score INT
      );
    `)
    const store = pglite.createStore(lp)
    const sc1 = await store.create('items', {
      name: 'Alpha',
      meta: { tags: ['a', 'b'] },
      score: 10,
    })
    const sc2 = await store.create('items', { name: 'beta%', meta: { k: 2 }, score: 20 })
    const badUuidFind = await store.findById('items', 'not-a-uuid')
    const badUuidUpdate = await store.updateById('items', 'not-a-uuid', { name: 'x' })
    const badUuidDelete = await store.deleteById('items', 'not-a-uuid')
    const inRes = (
      await store.findMany('items', { where: [{ field: 'score', operator: 'in', value: [10] }] })
    ).length
    const inEmpty = (
      await store.findMany('items', { where: [{ field: 'score', operator: 'in', value: [] }] })
    ).length
    const notInEmpty = (
      await store.findMany('items', { where: [{ field: 'score', operator: 'not_in', value: [] }] })
    ).length
    const ilikePct = (
      await store.findMany('items', { where: [{ field: 'name', operator: 'ilike', value: '%' }] })
    ).length
    const likePat = (
      await store.findMany('items', {
        where: [{ field: 'name', operator: 'like', value: 'alph%' }],
      })
    ).length
    const emptyUpdate = await store.updateById('items', sc1.data.id, {})

    // Migrations & idempotency
    const mp = track({ dataDir: 'memory://' })
    const initSql = `CREATE TABLE IF NOT EXISTS "todos" (
      "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      "title" TEXT NOT NULL,
      "meta" JSONB NOT NULL DEFAULT '{}'::jsonb,
      "created_at" TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS "todos_title_idx" ON "todos" USING btree ("title");`
    const tagsSql = `CREATE TABLE IF NOT EXISTS "tags" ("id" UUID NOT NULL);
    ALTER TABLE "tags" ADD CONSTRAINT "tags_pkey" PRIMARY KEY ("id");`
    await pglite.applyMigrations(mp, [
      { name: '0002_tags.sql', sql: tagsSql },
      { name: '0001_init.sql', sql: initSql },
    ])
    await pglite.applyMigrations(mp, [
      { name: '0002_tags.sql', sql: tagsSql },
      { name: '0001_init.sql', sql: initSql },
    ])
    const ledger = (
      await mp.query(`SELECT "file" FROM "${pglite.MIGRATION_LEDGER}" ORDER BY "file"`)
    ).rows.map((r) => r.file)
    const brokenMigErr = await captureError(() =>
      pglite.applyMigrations(mp, [
        { name: '0003_bad.sql', sql: 'CREATE TABLE oops (' },
        { name: '0004_worse.sql', sql: 'ALTER TABLE "missing" ADD COLUMN x int' },
      ]),
    )

    const idempotencyChecks = {
      dupTable: pglite.isIdempotencyError({ code: '42P07' }),
      missingColWithPhrase: pglite.isIdempotencyError(
        Object.assign(new Error('column "already exists" does not exist'), { code: '42703' }),
      ),
      invalidPartition42P16: pglite.isIdempotencyError(
        Object.assign(new Error('invalid partition key'), { code: '42P16' }),
      ),
      multiPk42P16: pglite.isIdempotencyError(
        Object.assign(new Error('multiple primary keys for table "tags" are not allowed'), {
          code: '42P16',
        }),
      ),
      syntax42601: pglite.isIdempotencyError(
        Object.assign(new Error('syntax error'), { code: '42601' }),
      ),
    }

    const endPool = pglite.createPool({ dataDir: 'memory://' })
    await endPool.query('SELECT 1')
    await endPool.end()
    await endPool.end()
    const queryAfterEndErr = await captureError(() => endPool.query('SELECT 1'))

    out({
      sqlCapabilities: pglite.sqlCapabilities,
      dataDirResolution,
      isolationCode: isolationErr?.code ?? null,
      multiRes: { rows: multiRes.rows, rowCount: multiRes.rowCount },
      ddlRowCount: ddlRes.rowCount,
      int8Default,
      int8Num,
      parserRow,
      persistence: {
        resolvedMatchesFull: resolvedDataDir === resolve(persistDir),
        sharedCount,
        stillOpenAfterFirstEnd,
        reopenedRow,
      },
      locking: {
        statsLocked,
        statsIdle,
        connectTimeoutErr,
        releasedConnErr,
        commitAfterRollbackErr,
        queryAfterFinishErr,
        nestedConnectErr,
        txRowsAfterAbort,
        queryAfterEndErr,
      },
      store: {
        createdMeta: sc1.data.meta,
        badUuidFind,
        badUuidUpdate,
        badUuidDelete,
        inRes,
        inEmpty,
        notInEmpty,
        ilikePct,
        likePat,
        emptyUpdateAffected: emptyUpdate.affected,
        secondName: sc2.data.name,
      },
      migrations: {
        ledger,
        brokenMigErr,
        idempotencyChecks,
      },
    })
  } finally {
    while (pools.length) await pools.pop().end()
    rmSync(workDir, { recursive: true, force: true })
  }
} else {
  throw new Error(`Unknown mode: ${String(input.mode)}`)
}
