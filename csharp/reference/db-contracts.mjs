import { text as readStdin } from 'node:stream/consumers'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { bond, getLogger } from '@molecule/api-bond'
import { setPool, withTransaction } from '@molecule/api-database'
import * as mysqlBond from '@molecule/api-database-mysql'
import * as pgBond from '@molecule/api-database-postgresql'
import * as sqliteBond from '@molecule/api-database-sqlite'
import { createStore as createSqliteStore } from '@molecule/api-database-sqlite'

const mysqlBase = import.meta.resolve('@molecule/api-database-mysql')
const mysqlUtilities = await import(new URL('./utilities.js', mysqlBase))
const mysqlDialect = await import(new URL('./sql-dialect.js', mysqlBase))
const sqliteBase = import.meta.resolve('@molecule/api-database-sqlite')
const sqliteSqlCode = await import(new URL('./sql-code.js', sqliteBase))

const input = JSON.parse(await readStdin(process.stdin))
const emit = (value) => process.stdout.write(JSON.stringify(value) + '\n')
console.log = () => {}
console.warn = () => {}
console.error = () => {}

function capture(fn) {
  try {
    return { value: fn() }
  } catch (e) {
    return {
      error: e.message,
      name: e.name,
      feature: e.feature,
      detail: e.detail,
      source: e.source,
    }
  }
}

async function captureAsync(fn) {
  try {
    return { value: await fn() }
  } catch (e) {
    return {
      error: e.message,
      name: e.name,
      feature: e.feature,
      detail: e.detail,
      source: e.source,
      sql: e.sql,
      code: e.code,
    }
  }
}

if (input.mode === 'sqlite-contract') {
  const ddlCases = [
    `'keep now() and ::jsonb''s'::text, "id::type", /* ::int */ -- ::bool\n      DEFAULT now()`,
    `$tag$ ::jsonb now() '$1' ? $$ $tag$, $$ $1::int $$`,
    'ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "bio" TEXT;',
    'ALTER TABLE "usersSecrets" DROP COLUMN IF EXISTS "userId";',
    '"id" UUID PRIMARY KEY DEFAULT gen_random_uuid()',
    '"createdAt" TIMESTAMPTZ DEFAULT now()',
    'DEFAULT NOW()',
    '"createdAt" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,',
    '"updatedAt" TIMESTAMPTZ DEFAULT current_timestamp',
    '"createdAt" < CURRENT_TIMESTAMP',
    "VALUES (7::int4, 'x'::varchar(3), '{}'::pg_catalog.text[], 1::double precision, 'a'::character varying(10), '2026-01-01'::timestamp with time zone)",
    `"data" JSONB DEFAULT '{}'::jsonb`,
    'ON "t" USING GIN ("col")',
    'ON "t" USING BTREE ("col")',
    "CREATE TABLE recipes (\n  id TEXT PRIMARY KEY,\n  created_at TEXT DEFAULT (datetime('now'))\n)",
  ]

  const placeholderCases = [
    ['SELECT * FROM users', undefined],
    ['SELECT * FROM users WHERE id = $1', undefined],
    ['SELECT * FROM users WHERE id = $1', []],
    ['SELECT * FROM users WHERE name = $1 AND age = $2', ['Alice', 30]],
    ['SELECT * FROM users WHERE age = $2 AND name = $1', ['Alice', 30]],
    ['SELECT * FROM users WHERE first = $1 AND last = $1', ['Alice']],
    ['SELECT $3, $1, $3, $2', ['a', 'b', 'c']],
    ['SELECT 1', ['unused']],
    ['INSERT INTO t (a, b) VALUES (?, ?)', ['x', 7]],
    ["SELECT '\\', col$2, [na?me], /* /* $8 */ $1", [7]],
    ["SELECT 'it''s $4?' /* ? */", [7]],
    ["SELECT E'it\\'s $9?', $1", [7]],
    ['SELECT $tag$ $1 ? $tag$, $$ $2 $$, $1::int', [7]],
    ['SELECT ?, $1', [7]],
    ['SELECT * FROM t WHERE a = $1 AND b = $2', ['x']],
    ['SELECT * FROM t WHERE a = $0', ['x']],
    ['SELECT $1 FROM t', ['a', 'b']],
    ['SELECT $1 FROM t', ['a', 'b', 'c']],
  ]

  const maskCases = [
    ['SELECT \'a\', "tbl", `col`, [br], /* c */ -- ln\nFROM t', false],
    ['SELECT \'a\', "tbl", `col`, "a-b", [br], /* c */ -- ln\nFROM t', true],
  ]

  const normalizedRows = sqliteBond.normalizeSqliteRows(
    [
      { flag: 1, off: 0, bool2: 1, data: '{"a":1}', bad: '{not-json', name: 'x', num: 5 },
      { flag: null, off: 1, bool2: 0, data: '[1,2]', bad: null, name: 'y', num: 0 },
    ],
    [
      { name: 'flag', type: 'BOOLEAN' },
      { name: 'off', type: 'BOOLEAN' },
      { name: 'bool2', type: 'bool' },
      { name: 'data', type: 'JSONB' },
      { name: 'bad', type: 'JSON' },
      { name: 'name', type: 'TEXT' },
      { name: 'num', type: 'INTEGER' },
    ],
  )

  const coerced = [true, false, null, 42, 'hello', { a: 1 }, ['x', 'y']].map((v) =>
    sqliteBond.coerceSqliteParam(v),
  )

  emit({
    capabilities: sqliteBond.sqlCapabilities,
    ledger: sqliteBond.MIGRATION_LEDGER,
    ddl: ddlCases.map((sql) => ({ sql, translated: sqliteBond.translateDdlToSqlite(sql) })),
    placeholders: placeholderCases.map(([sql, values]) => ({
      sql,
      values,
      outcome: capture(() => sqliteBond.convertPlaceholders(sql, values)),
    })),
    masks: maskCases.map(([sql, keep]) => ({
      sql,
      keep,
      masked: sqliteSqlCode.maskSql(sql, keep),
    })),
    coerced,
    normalizedRows,
  })
} else if (input.mode === 'sqlite-live') {
  const dir = mkdtempSync(join(tmpdir(), 'mol-ref-sqlite-'))
  try {
    const dbPath = join(dir, 'nested', 'app.db')
    const migDir = join(dir, 'migrations')
    mkdirSync(migDir, { recursive: true })
    writeFileSync(
      join(migDir, '001_init.sql'),
      `BEGIN IMMEDIATE;
CREATE TABLE IF NOT EXISTS "projects" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "userId" UUID NOT NULL,
  "active" BOOLEAN NOT NULL DEFAULT 1,
  "packages" JSONB NOT NULL DEFAULT '[]'::jsonb,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "idx_projects_user" ON "projects" USING BTREE ("userId") WHERE "active" = 1;
CREATE UNIQUE INDEX IF NOT EXISTS "idx_projects_unique_active" ON "projects" ("userId") WHERE "active" = 1;
CREATE TABLE IF NOT EXISTS "items" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "projectId" UUID NOT NULL REFERENCES "projects"("id") ON DELETE CASCADE,
  "title" TEXT NOT NULL
);
COMMIT;`,
    )
    writeFileSync(
      join(migDir, '002_alter.sql'),
      `ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "summary" TEXT;
ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "userId" UUID;
ALTER TABLE "projects" DROP COLUMN IF EXISTS "nonexistent_col";`,
    )

    const prevPath = process.env.SQLITE_PATH
    process.env.SQLITE_PATH = dbPath
    try {
      await sqliteBond.createMigrator(migDir)()
      // Second run should skip recorded files cleanly
      await sqliteBond.createMigrator(migDir)()

      const pool = sqliteBond.createPool({ path: dbPath })
      const stats = pool.stats()
      const fkPragma = await pool.query('PRAGMA foreign_keys')
      const busyPragma = await pool.query('PRAGMA busy_timeout')
      const walPragma = await pool.query('PRAGMA journal_mode')

      // Insert bare row relying on translated defaults
      await pool.query('INSERT INTO "projects" ("userId") VALUES ($1)', ['u1'])
      const proj = (await pool.query('SELECT * FROM "projects" WHERE "userId" = $1', ['u1']))
        .rows[0]

      // Foreign key cascade check
      await pool.query('INSERT INTO "items" ("projectId", "title") VALUES ($1, $2)', [
        proj.id,
        'child',
      ])
      await pool.query('DELETE FROM "projects" WHERE "id" = $1', [proj.id])
      const itemsAfterCascade = (await pool.query('SELECT COUNT(*) AS n FROM "items"')).rows[0].n

      // Unique partial index check
      await pool.query('INSERT INTO "projects" ("id", "userId", "active") VALUES ($1, $2, $3)', [
        'p1',
        'u2',
        false,
      ])
      await pool.query('INSERT INTO "projects" ("id", "userId", "active") VALUES ($1, $2, $3)', [
        'p2',
        'u2',
        false,
      ])
      const inactiveCount = (
        await pool.query('SELECT COUNT(*) AS n FROM "projects" WHERE "userId" = $1', ['u2'])
      ).rows[0].n
      await pool.query('INSERT INTO "projects" ("id", "userId", "active") VALUES ($1, $2, $3)', [
        'p3',
        'u2',
        true,
      ])
      const dupActiveErr = await captureAsync(() =>
        pool.query('INSERT INTO "projects" ("id", "userId", "active") VALUES ($1, $2, $3)', [
          'p4',
          'u2',
          true,
        ]),
      )

      // Standalone BEGIN rejected
      const standaloneBeginErr = await captureAsync(() => pool.query('BEGIN'))

      // Nested checkout inside withTransaction rejected
      setPool(pool)
      const nestedConnectErr = await withTransaction(async () => captureAsync(() => pool.connect()))
      const nestedEndErr = await withTransaction(async () => captureAsync(() => pool.end()))

      // Query on released connection / finished tx
      const conn = await pool.connect()
      conn.release()
      const releasedErr = await captureAsync(() => conn.query('SELECT 1'))
      const tx = await pool.transaction()
      await tx.rollback()
      const finishedTxErr = await captureAsync(() => tx.query('SELECT 1'))
      const doubleCommitErr = await captureAsync(() => tx.commit())

      // Store error table enrichment
      const store = createSqliteStore(pool)
      const badColErr = await captureAsync(() =>
        store.findMany('projects', { where: [{ field: 'missing_col', operator: '=', value: 1 }] }),
      )

      const ledgerRows = (
        await pool.query(
          `SELECT "file", "namespace" FROM "${sqliteBond.MIGRATION_LEDGER}" ORDER BY "file"`,
        )
      ).rows
      await pool.end()

      // Bad migration errors
      const badMigDir = join(dir, 'bad-migs')
      mkdirSync(badMigDir, { recursive: true })
      writeFileSync(join(badMigDir, '001_bad_tx.sql'), 'BEGIN; SELECT 1; COMMIT; SELECT 2;')
      const badTxErr = await captureAsync(() => sqliteBond.createMigrator(badMigDir)())

      // Ambiguous legacy migration check
      const ambDir1 = join(dir, 'amb1')
      const ambDir2 = join(dir, 'amb2')
      mkdirSync(ambDir1, { recursive: true })
      mkdirSync(ambDir2, { recursive: true })
      writeFileSync(join(ambDir1, '001_init.sql'), 'SELECT 1;')
      writeFileSync(join(ambDir2, '001_init.sql'), 'SELECT 1;')
      const ambDb = join(dir, 'amb.db')
      process.env.SQLITE_PATH = ambDb
      const ambPool = sqliteBond.createPool({ path: ambDb })
      await ambPool.query(
        `CREATE TABLE "${sqliteBond.MIGRATION_LEDGER}" ("file" TEXT PRIMARY KEY, "applied_at" TEXT NOT NULL)`,
      )
      await ambPool.query(
        `INSERT INTO "${sqliteBond.MIGRATION_LEDGER}" ("file", "applied_at") VALUES ($1, $2)`,
        ['001_init.sql', '2026-01-01T00:00:00.000Z'],
      )
      await ambPool.end()
      const ambiguousErr = await captureAsync(() =>
        sqliteBond.createMigrator(ambDir1, { namespace: 'pkg', legacyDirectories: [ambDir2] })(),
      )

      emit({
        stats,
        fkPragma: fkPragma.rows[0],
        busyPragma: busyPragma.rows[0],
        walPragma: walPragma.rows[0],
        generatedIdPattern: /^[0-9a-f]{32}$/.test(proj.id),
        generatedIsoPattern: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(proj.createdAt),
        projActive: proj.active,
        projPackages: proj.packages,
        itemsAfterCascade,
        inactiveCount,
        dupActiveFailed: Boolean(dupActiveErr.error),
        standaloneBeginErr: standaloneBeginErr.error,
        nestedConnectErr: nestedConnectErr.error,
        nestedEndErr: nestedEndErr.error,
        releasedErr: releasedErr.error,
        finishedTxErr: finishedTxErr.error,
        doubleCommitErr: doubleCommitErr.error,
        badColErrHasTable: badColErr.error?.includes('(table "projects")') ?? false,
        ledgerRows,
        badTxErr: badTxErr.error,
        ambiguousErr: ambiguousErr.error,
      })
    } finally {
      if (prevPath === undefined) delete process.env.SQLITE_PATH
      else process.env.SQLITE_PATH = prevPath
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
} else if (input.mode === 'mysql-contract') {
  const ddlCases = [
    [
      `"UUID" TEXT DEFAULT 'literal::text UUID JSONB ''CREATE INDEX IF NOT EXISTS idx''; __mol_ddl_0_'::text, "id" UUID /* DEFAULT gen_random_uuid() ::jsonb CREATE INDEX IF NOT EXISTS idx */`,
      undefined,
    ],
    ['SELECT 7::int4, 8::pg_catalog.int8[], 9::numeric(10, 2)', undefined],
    ['"id" UUID, "at" TIMESTAMPTZ, "data" JSONB', undefined],
    ['"id" UUID PRIMARY KEY DEFAULT gen_random_uuid()', undefined],
    [`DEFAULT '{}'::jsonb`, undefined],
    ['CREATE INDEX IF NOT EXISTS "i" ON "t" ("c");', undefined],
    ['CREATE UNIQUE INDEX IF NOT EXISTS "i" ON "t" ("c");', undefined],
    ['ALTER TABLE "article_tags" ADD COLUMN IF NOT EXISTS "position" INTEGER;', undefined],
    [`"s" TEXT NOT NULL DEFAULT 'draft'`, undefined],
    ['"d" DATE DEFAULT CURRENT_DATE', undefined],
    [
      'CREATE TABLE "t" (\n  "id" UUID PRIMARY KEY,\n  "email" VARCHAR(1023) UNIQUE,\n  "ownerId" UUID REFERENCES "users"("id") ON DELETE CASCADE\n);\nCREATE INDEX "i" ON "t" ("email");',
      undefined,
    ],
    [
      'CREATE TABLE "t" (\n  "id" UUID PRIMARY KEY,\n  "data" JSONB\n);\nCREATE INDEX "i" ON "t" ("data");',
      undefined,
    ],
    ['CREATE UNIQUE INDEX "i" ON "t" ("a", COALESCE("b", \'\'));', undefined],
    [
      'CREATE TABLE "resource-shares" (\n  "id" UUID PRIMARY KEY,\n  "rt" VARCHAR(255)\n);\nCREATE INDEX "i" ON "resource-shares" ("rt");',
      undefined,
    ],
    ['CREATE INDEX "i" ON "t" ("c") WHERE "deletedAt" IS NULL;', undefined],
    [
      '-- CREATE UNIQUE INDEX "i" ON "t" ("c") WHERE "c" IS NOT NULL;\nINSERT INTO "notes" ("body") VALUES (\'CREATE UNIQUE INDEX "i" ON "t" ("c") WHERE "c" IS NOT NULL;\');\nCREATE INDEX "plain" ON "t" ("c");',
      undefined,
    ],
    [
      'CREATE TABLE IF NOT EXISTS "payment_methods" (\n  "id" UUID PRIMARY KEY,\n  "userId" UUID NOT NULL,\n  "isDefault" BOOLEAN NOT NULL DEFAULT false\n);\nCREATE UNIQUE INDEX IF NOT EXISTS "payment_methods_userId_default_idx"\n  ON "payment_methods" ("userId") WHERE "isDefault" = true;',
      'payment_methods.sql',
    ],
    [
      'CREATE UNIQUE INDEX "courses_org_slug_idx"\n  ON "courses" ("org_id", "slug")\n  WHERE "slug" IS NOT NULL;',
      undefined,
    ],
    [
      '-- setup for courses\ncreate unique index if not exists "courses_org_slug_idx"\n  on "courses" ("org_id", "slug") where "slug" is not null;',
      undefined,
    ],
  ]

  const placeholderCases = [
    [
      `'it''s $4', "quoted $6 ?", \`column$7\`, name$9,\n      $body$ $$ $? $8 $body$, $$ $9 $$, /* $7 ? */ 2 -- $6 ?\n      # $4 ?\n      $2::int, $1, $2`,
      ['first', 'second'],
      false,
      undefined,
    ],
    [String.raw`SELECT 'it\'s $4 ?', 1--$1`, [4], false, undefined],
    ['SELECT "$1 ?" # ?\n', [9], false, undefined],
    ['SELECT $1, ?', [1, 2], false, undefined],
    ['SELECT $1', undefined, false, undefined],
    ['SELECT ?? AS field, "??", ? /* ?? */', ['name', 9], true, undefined],
    ['SELECT * FROM users WHERE age = $2 AND name = $1', ['Alice', 30], false, undefined],
    ['SELECT * FROM users WHERE first = $1 OR last = $1', ['Alice'], false, undefined],
    ['SELECT 1', ['unused'], false, undefined],
    ['INSERT INTO t (a, b) VALUES (?, ?)', ['x', 7], false, undefined],
    ['SELECT $1 FROM t', ['a', 'b'], false, undefined],
    ['SELECT * FROM t WHERE a = $1 AND b = $2', ['x'], false, undefined],
    ['SELECT * FROM t WHERE a = $0', ['x'], false, undefined],
    [
      String.raw`SELECT 'a\' , $1`,
      [5],
      false,
      { backslashEscapes: false, ansiQuotes: false, version: 80036, maria: false },
    ],
    [
      'SELECT /*!80000 $1 */',
      [5],
      false,
      { backslashEscapes: true, ansiQuotes: false, version: 80036, maria: false },
    ],
    [
      'SELECT /*!90000 $1 */',
      [5],
      false,
      { backslashEscapes: true, ansiQuotes: false, version: 80036, maria: false },
    ],
    [
      'SELECT /*M!100200 $1 */',
      [5],
      false,
      { backslashEscapes: true, ansiQuotes: false, version: 100500, maria: true },
    ],
  ]

  const findPartialCases = [
    'CREATE UNIQUE INDEX "u" ON "t" ("a") WHERE "b" = true;',
    'CREATE INDEX "n" ON "t" ("a") WHERE "b" = true;',
    'CREATE UNIQUE INDEX "f" ON "t" ("a");',
    '-- CREATE UNIQUE INDEX "c" ON "t" ("a") WHERE "b" = true;',
  ]

  const prevUrl = process.env.MYSQL_URL
  const prevDb = process.env.MYSQL_DATABASE
  delete process.env.MYSQL_URL
  delete process.env.MYSQL_DATABASE
  const missingConfig = capture(() => mysqlBond.createPool())
  if (prevUrl !== undefined) process.env.MYSQL_URL = prevUrl
  if (prevDb !== undefined) process.env.MYSQL_DATABASE = prevDb

  const normalizedRows = mysqlUtilities.normalizeMysqlRows(
    [{ flag: 1, off: 0, cnt: 5 }],
    [
      { name: 'flag', type: 1, columnLength: 1 },
      { name: 'off', type: 1, columnLength: 1 },
      { name: 'cnt', type: 1, columnLength: 4 },
    ],
  )

  const coerced = [{ a: 1 }, ['x'], null, false, true, 7, 'hi'].map((v) =>
    mysqlUtilities.coerceMysqlParam(v),
  )

  emit({
    capabilities: mysqlBond.sqlCapabilities,
    ledger: mysqlBond.MIGRATION_LEDGER,
    ddl: ddlCases.map(([sql, source]) => ({
      sql,
      source,
      outcome: capture(() => mysqlUtilities.translateDdlToMysql(sql, source ? { source } : {})),
    })),
    placeholders: placeholderCases.map(([sql, values, escapeId, syntax]) => ({
      sql,
      values,
      escapeId,
      syntax,
      outcome: capture(() =>
        mysqlUtilities.convertPlaceholders(
          sql,
          values,
          escapeId ? (id) => '`' + id.replace(/`/g, '``').replace(/\./g, '`.`') + '`' : undefined,
          syntax,
        ),
      ),
    })),
    findPartial: findPartialCases.map((sql) => ({
      sql,
      found: mysqlDialect.findUniquePartialIndex(sql),
    })),
    missingConfig,
    coerced,
    normalizedRows,
  })
} else if (input.mode === 'postgres-contract') {
  const warnings = []
  const errors = []
  bond('logger', {
    trace() {},
    debug() {},
    info() {},
    warn(...args) {
      warnings.push(args.map(String).join(' '))
    },
    error(...args) {
      errors.push(args.map(String).join(' '))
    },
  })

  const localUrls = [
    'postgres://localhost:5432/myapp',
    'postgres://127.0.0.1:5432/myapp',
    'postgres://user:pw@172.17.0.1:5432/myapp?sslmode=disable',
    'postgres:///myapp',
    'postgresql:///myapp',
    'postgres://user:secret@db.example-cloud.com:5432/app',
  ]

  const prevReject = process.env.DATABASE_SSL_REJECT_UNAUTHORIZED
  const prevCa = process.env.PGSSLROOTCERT
  const prevDbUrl = process.env.DATABASE_URL
  const tmpDir = mkdtempSync(join(tmpdir(), 'mol-pg-ssl-'))
  try {
    delete process.env.DATABASE_SSL_REJECT_UNAUTHORIZED
    delete process.env.PGSSLROOTCERT

    const localResults = localUrls.map((url) => ({
      url,
      isLocal: pgBond.isLocalUrl(url),
      ssl: pgBond.deriveSsl(url),
    }))

    const caFile = join(tmpDir, 'ca.pem')
    const caPem = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n'
    writeFileSync(caFile, caPem)
    process.env.PGSSLROOTCERT = caFile
    const withCa = pgBond.deriveSsl('postgres://user:pw@db.example-cloud.com:5432/app')

    process.env.PGSSLROOTCERT = join(tmpDir, 'missing.pem')
    const missingCa = pgBond.deriveSsl('postgres://user:pw@db.example-cloud.com:5432/app')
    const missingCaErrors = errors.length

    delete process.env.PGSSLROOTCERT
    const noVerifyUrl = pgBond.deriveSsl(
      'postgres://user:pw@db.example-cloud.com:5432/app?sslmode=no-verify',
    )
    process.env.DATABASE_SSL_REJECT_UNAUTHORIZED = 'false'
    const envOptOut = pgBond.deriveSsl('postgres://user:pw@db.example-cloud.com:5432/app')
    const warningCountAfterTwoCalls = warnings.length

    delete process.env.DATABASE_URL
    const missingDbUrl = capture(() => pgBond.pool.query('SELECT 1'))

    emit({
      capabilities: pgBond.sqlCapabilities,
      ledger: pgBond.MIGRATION_LEDGER,
      localResults,
      withCa,
      missingCa,
      missingCaErrors,
      noVerifyUrl,
      envOptOut,
      warningCountAfterTwoCalls,
      warningText: warnings[0],
      missingDbUrl,
    })
  } finally {
    if (prevReject === undefined) delete process.env.DATABASE_SSL_REJECT_UNAUTHORIZED
    else process.env.DATABASE_SSL_REJECT_UNAUTHORIZED = prevReject
    if (prevCa === undefined) delete process.env.PGSSLROOTCERT
    else process.env.PGSSLROOTCERT = prevCa
    if (prevDbUrl === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = prevDbUrl
    rmSync(tmpDir, { recursive: true, force: true })
  }
} else if (input.mode === 'postgres-live') {
  const pool = pgBond.createPool(input.config)
  try {
    const stmtTimeout = (await pool.query('SHOW statement_timeout')).rows[0].statement_timeout
    const idleTimeout = (await pool.query('SHOW idle_in_transaction_session_timeout')).rows[0]
      .idle_in_transaction_session_timeout
    const stats = pool.stats()
    const standaloneBeginErr = await captureAsync(() => pool.query('BEGIN'))
    setPool(pool)
    const nestedConnectErr = await withTransaction(async () => captureAsync(() => pool.connect()))
    const nestedEndErr = await withTransaction(async () => captureAsync(() => pool.end()))
    const conn = await pool.connect()
    conn.release()
    const releasedErr = await captureAsync(() => conn.query('SELECT 1'))
    const tx = await pool.transaction()
    await tx.rollback()
    const finishedTxErr = await captureAsync(() => tx.query('SELECT 1'))
    const commitAfterRollbackErr = await captureAsync(() => tx.commit())

    const abortedTx = await pool.transaction()
    await captureAsync(() => abortedTx.query('SELECT 1 / 0'))
    const abortedCommitErr = await captureAsync(() => abortedTx.commit())

    emit({
      stmtTimeout,
      idleTimeout,
      hasStats:
        typeof stats?.total === 'number' &&
        typeof stats?.idle === 'number' &&
        typeof stats?.waiting === 'number',
      standaloneBeginErr: standaloneBeginErr.error,
      nestedConnectErr: nestedConnectErr.error,
      nestedEndErr: nestedEndErr.error,
      releasedErr: releasedErr.error,
      finishedTxErr: finishedTxErr.error,
      commitAfterRollbackErr: commitAfterRollbackErr.error,
      abortedCommitErr: abortedCommitErr.error,
    })
  } finally {
    await pool.end()
  }
} else if (input.mode === 'mysql-live') {
  const pool = mysqlBond.createPool({ ...input.config, connectionString: '' })
  try {
    const hasStats = pool.stats !== undefined
    const standaloneBeginErr = await captureAsync(() => pool.query('BEGIN'))
    const standaloneAutocommitErr = await captureAsync(() => pool.query('SET autocommit = 0'))
    setPool(pool)
    const nestedConnectErr = await withTransaction(async () => captureAsync(() => pool.connect()))
    const nestedEndErr = await withTransaction(async () => captureAsync(() => pool.end()))
    const conn = await pool.connect()
    conn.release()
    const releasedErr = await captureAsync(() => conn.query('SELECT 1'))
    const tx = await pool.transaction()
    await tx.rollback()
    const finishedTxErr = await captureAsync(() => tx.query('SELECT 1'))
    const commitAfterRollbackErr = await captureAsync(() => tx.commit())

    emit({
      hasStats,
      standaloneBeginErr: standaloneBeginErr.error,
      standaloneAutocommitErr: standaloneAutocommitErr.error,
      nestedConnectErr: nestedConnectErr.error,
      nestedEndErr: nestedEndErr.error,
      releasedErr: releasedErr.error,
      finishedTxErr: finishedTxErr.error,
      commitAfterRollbackErr: commitAfterRollbackErr.error,
    })
  } finally {
    await pool.end()
  }
} else {
  throw new Error('Unknown mode: ' + input.mode)
}
