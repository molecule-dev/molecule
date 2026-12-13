import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { bond } from '@molecule/api-bond'
import { setStore } from '@molecule/api-database'
import { setProvider as setRealtimeProvider } from '@molecule/api-realtime'
import {
  collectForeignKeys,
  collectIndexes,
  connectRemote,
  isMutating,
  parseMysqlDatabase,
  quoteIdentifier,
  serverTarget,
  sqliteFileWithin,
} from '@molecule/api-database-remote'
import {
  collectReferences,
  columnIndexToLetters,
  columnLettersToIndex,
  evaluate,
  formatCellReference,
  iterateRange,
  parseCellRange,
  parseCellReference,
  parseFormula,
  Sheet,
  tokenize,
  topologicalSort,
} from '@molecule/api-formula-engine'
import {
  bundleRepo,
  checkpointRepo,
  DEFAULT_SKIP_DIRS,
  discoverRepos,
  headOnRemote,
  RECONSTRUCTION_MISMATCH_KINDS,
  restoreRepo,
  UNREADABLE_REASONS,
  verifyBundle,
  verifyBundleRestorable,
  verifyWorkspaceReconstruction,
} from '@molecule/api-git-workspace'
import {
  computeLeaderboard,
  deleteEvents,
  getLeaderboard,
  isInWindow,
  recordMetric,
  resolveWindow,
  rollupLeaderboard,
} from '@molecule/api-leaderboard'
import {
  addRouteToDoc,
  annotateOperation,
  createOpenApiHandler,
  defineOpenApi,
  isJsonSchema,
  normalizePath,
  resolveRef,
  routeToOperation,
  validateRequest,
} from '@molecule/api-openapi'
import {
  assertCanAct,
  broadcast,
  channelFor,
  closeRoom,
  createRoom,
  InvalidJoinCodeError,
  joinRoom,
  leaveRoom,
  listMembers,
  RoomCapacityExceededError,
  RoomNotFoundError,
  subscribe,
  UnauthorizedRoomActionError,
} from '@molecule/api-realtime-rooms'

const kind = process.argv[2]
const normalize = (v) => JSON.parse(JSON.stringify(v))

const captureErr = async (fn) => {
  try {
    await fn()
    return null
  } catch (e) {
    return { name: e?.name ?? 'Error', code: e?.code ?? null, message: e?.message ?? String(e) }
  }
}

const makeSqliteFactory = () => (file, opts) => {
  const db = new DatabaseSync(file, { readOnly: opts?.readonly === true && file !== ':memory:' })
  return {
    prepare(sql) {
      const stmt = db.prepare(sql)
      const cols = stmt.columns ? stmt.columns() : []
      const reader = cols.length > 0
      return {
        reader,
        all: (...params) => stmt.all(...params).map((r) => ({ ...r })),
        run: (...params) => {
          const info = stmt.run(...params)
          return { changes: Number(info.changes ?? 0) }
        },
        columns: () => cols.map((c) => ({ name: c.name, type: c.type ?? null })),
      }
    },
    close: () => db.close(),
  }
}

const makeInMemoryStore = () => {
  const tables = new Map()
  let seq = 1
  const tableOf = (name) => {
    if (!tables.has(name)) tables.set(name, [])
    return tables.get(name)
  }
  const toComparable = (v) => (v instanceof Date ? v.toISOString() : v)
  const matches = (row, where = []) =>
    where.every((c) => {
      const val = toComparable(row[c.field])
      const target = toComparable(c.value)
      switch (c.operator) {
        case '=':
          return val === target
        case '!=':
          return val !== target
        case '>':
          return val > target
        case '<':
          return val < target
        case '>=':
          return val >= target
        case '<=':
          return val <= target
        case 'is_null':
          return val === null || val === undefined
        case 'is_not_null':
          return val !== null && val !== undefined
        default:
          return false
      }
    })

  return {
    async findById(table, id) {
      return tableOf(table).find((r) => r.id === id) ?? null
    },
    async findOne(table, where) {
      return tableOf(table).find((r) => matches(r, where)) ?? null
    },
    async findMany(table, opts = {}) {
      let rows = tableOf(table).filter((r) => matches(r, opts.where ?? []))
      for (const order of [...(opts.orderBy ?? [])].reverse()) {
        rows = [...rows].sort((a, b) => {
          const av = toComparable(a[order.field])
          const bv = toComparable(b[order.field])
          const cmp = av < bv ? -1 : av > bv ? 1 : 0
          return order.direction === 'desc' ? -cmp : cmp
        })
      }
      const offset = opts.offset ?? 0
      const limit = opts.limit ?? rows.length
      return rows.slice(offset, offset + limit)
    },
    async count(table, where = []) {
      return tableOf(table).filter((r) => matches(r, where)).length
    },
    async create(table, data) {
      const row = { ...data }
      if (row.id === undefined) row.id = `row-${seq++}`
      for (const [k, v] of Object.entries(row)) {
        if (v instanceof Date) row[k] = v.toISOString()
      }
      tableOf(table).push(row)
      return { data: { ...row }, affected: 1 }
    },
    async updateById() {
      return { data: null, affected: 0 }
    },
    async updateMany() {
      return { data: null, affected: 0 }
    },
    async deleteById(table, id) {
      return this.deleteMany(table, [{ field: 'id', operator: '=', value: id }])
    },
    async deleteMany(table, where) {
      const list = tableOf(table)
      const kept = list.filter((r) => !matches(r, where))
      const affected = list.length - kept.length
      tables.set(table, kept)
      return { data: null, affected }
    },
  }
}

if (kind === 'database-remote') {
  const mutatingCases = [
    'SELECT 1',
    '  -- lead comment\n  SELECT * FROM users',
    '/* block */ WITH cte AS (SELECT 1) SELECT * FROM cte',
    'EXPLAIN SELECT 1',
    'PRAGMA table_info("users")',
    'INSERT INTO users VALUES (1)',
    '/* sneaky */ UPDATE users SET a = 1',
    '-- comment\nDELETE FROM users',
    'DROP TABLE users',
    'FOOBAR something',
    '   -- only comment',
  ].map((s) => isMutating(s))

  const publicResolve = async (host) =>
    host === 'db.public.test'
      ? [{ address: '93.184.216.34', family: 4 }]
      : host === 'db6.public.test'
        ? [{ address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 }]
        : [{ address: '127.0.0.1', family: 4 }]

  const pgTarget = await serverTarget(
    'postgresql://reader:secret@db.public.test:5432/analytics?sslmode=require',
    'postgresql',
    { resolve: publicResolve },
  )
  const pgVerifyFull = await serverTarget(
    'postgres://u:p@db.public.test/app?sslmode=verify-full',
    'postgresql',
    { resolve: publicResolve },
  )
  const pgV6 = await serverTarget('postgresql://u:p@db6.public.test:5432/db', 'postgresql', {
    resolve: publicResolve,
  })
  const mysqlTarget = await serverTarget(
    'mysql://root:pw@db.public.test:3306/shop?ssl=true',
    'mysql',
    { resolve: publicResolve },
  )
  const mysqlPrivateAllowed = await serverTarget(
    'mariadb://root:pw@127.0.0.1:3306/shop?ssl={"rejectUnauthorized":true}',
    'mysql',
    { allowPrivateNetworks: true },
  )

  const targetErrors = {
    badUrl: await captureErr(() => serverTarget('not a url', 'postgresql')),
    badPgScheme: await captureErr(() => serverTarget('socket:///var/run/pg', 'postgresql')),
    badMysqlScheme: await captureErr(() =>
      serverTarget('postgresql://a@db.public.test/x', 'mysql'),
    ),
    multiHost: await captureErr(() =>
      serverTarget('postgresql://u:p@a.test,b.test/db', 'postgresql', {
        allowPrivateNetworks: true,
      }),
    ),
    pathHost: await captureErr(() =>
      serverTarget('postgresql://u:p@%2Fvar%2Frun/db', 'postgresql', {
        allowPrivateNetworks: true,
      }),
    ),
    badSetting: await captureErr(() =>
      serverTarget('postgresql://u:p@db.public.test/db?host=127.0.0.1', 'postgresql', {
        resolve: publicResolve,
      }),
    ),
    dupSetting: await captureErr(() =>
      serverTarget(
        'postgresql://u:p@db.public.test/db?sslmode=require&sslmode=disable',
        'postgresql',
        { resolve: publicResolve },
      ),
    ),
    privateRefused: await captureErr(() =>
      serverTarget('postgresql://u:p@127.0.0.1/db', 'postgresql'),
    ),
    rebindRefused: await captureErr(() =>
      serverTarget('postgresql://u:p@rebind.test/db', 'postgresql', { resolve: publicResolve }),
    ),
  }

  const rootDir = mkdtempSync(join(tmpdir(), 'remdb-ref-'))
  let sqlitePathChecks
  try {
    const insideFile = join(rootDir, 'app.sqlite')
    sqlitePathChecks = {
      memory: sqliteFileWithin(':memory:', []),
      noRootsErr: await captureErr(() => sqliteFileWithin(insideFile, [])),
      outsideErr: await captureErr(() => sqliteFileWithin('/etc/passwd', [rootDir])),
      insideOk: sqliteFileWithin(insideFile, [rootDir]).endsWith('/app.sqlite'),
    }
  } finally {
    rmSync(rootDir, { recursive: true, force: true })
  }

  const sqlite = await connectRemote(
    { url: ':memory:', type: 'sqlite' },
    { sqliteFactory: makeSqliteFactory() },
  )
  await sqlite.runQuery('CREATE TABLE teams (id INTEGER PRIMARY KEY, name TEXT NOT NULL)')
  await sqlite.runQuery(
    "CREATE TABLE members (id INTEGER PRIMARY KEY, team_id INTEGER NOT NULL REFERENCES teams(id), email TEXT NOT NULL DEFAULT 'x@y')",
  )
  await sqlite.runQuery('CREATE UNIQUE INDEX idx_members_email ON members(email)')
  await sqlite.runQuery('INSERT INTO teams (id, name) VALUES (?, ?)', [1, 'Alpha'])
  await sqlite.runQuery('INSERT INTO members (id, team_id, email) VALUES (?, ?, ?)', [
    1,
    1,
    'a@b.com',
  ])
  await sqlite.runQuery('INSERT INTO members (id, team_id, email) VALUES (?, ?, ?)', [
    2,
    1,
    'c@d.com',
  ])
  await sqlite.runQuery('INSERT INTO members (id, team_id, email) VALUES (?, ?, ?)', [
    3,
    1,
    'e@f.com',
  ])
  const schemas = await sqlite.listSchemas()
  const tables = await sqlite.listTables()
  const described = await sqlite.describeTable('main', 'members')
  const truncatedRes = await sqlite.runQuery('SELECT id, email FROM members ORDER BY id', [], {
    maxRows: 2,
  })
  const missingTableErr = await captureErr(() => sqlite.describeTable('main', 'nope'))
  await sqlite.disconnect()
  const disconnectedErr = await captureErr(() => sqlite.listSchemas())

  const roSqlite = await connectRemote(
    { url: ':memory:', type: 'sqlite', readonly: true },
    { sqliteFactory: makeSqliteFactory() },
  )
  const readonlyErr = await captureErr(() => roSqlite.runQuery('INSERT INTO x VALUES (1)'))
  await roSqlite.disconnect()

  const unsupportedErr = await captureErr(() => connectRemote({ url: 'x', type: 'oracle' }))
  const emptyUrlErr = await captureErr(() => connectRemote({ url: '', type: 'sqlite' }))

  console.log(
    JSON.stringify(
      normalize({
        mutatingCases,
        pgTarget,
        pgVerifyFull: {
          connectionString: pgVerifyFull.connectionString,
          sslRejectUnauthorized: pgVerifyFull.ssl?.rejectUnauthorized ?? null,
        },
        pgV6,
        mysqlTarget,
        mysqlPrivateAllowed,
        targetErrors,
        sqlitePathChecks,
        quoteId: quoteIdentifier('my"table'),
        parseDb: [
          parseMysqlDatabase('mysql://u:p@h:3306/my_db'),
          parseMysqlDatabase('mysql://u:p@h:3306/'),
        ],
        collectedIndexes: collectIndexes([
          { index_name: 'idx_ab', column_name: 'a', is_unique: true },
          { index_name: 'idx_ab', column_name: 'b', is_unique: true },
        ]),
        collectedFks: collectForeignKeys([
          {
            constraint_name: 'fk_1',
            column_name: 'team_id',
            foreign_schema: 'public',
            foreign_table: 'teams',
            foreign_column: 'id',
          },
        ]),
        schemas,
        tables,
        described,
        truncatedRes: {
          columns: truncatedRes.columns.map((c) => c.name),
          rows: truncatedRes.rows,
          rowCount: truncatedRes.rowCount,
          truncated: truncatedRes.truncated,
        },
        missingTableErr,
        disconnectedErr,
        readonlyErr,
        unsupportedErr,
        emptyUrlErr,
      }),
    ),
  )
} else if (kind === 'formula-engine') {
  const refs = {
    colIdx: ['A', 'Z', 'AA', 'AZ', 'XFD'].map(columnLettersToIndex),
    colLet: [0, 25, 26, 51, 16383].map(columnIndexToLetters),
    parsedRef: [parseCellReference('A1'), parseCellReference('$BC$42'), parseCellReference('bad')],
    parsedRange: parseCellRange('B2:A1'),
    formatted: formatCellReference({ col: 2, row: 4 }),
    iterated: [...iterateRange(parseCellRange('A1:B2'))],
  }
  const tokens = tokenize('SUM(A1:A3) + IF(B1>=10, "hi ""there""", -5%)')
  const ast = parseFormula('=2 ^ 3 ^ 2 + 10 * 2 - 4 / 2')
  const astRefs = collectReferences(parseFormula('=SUM(A1:B2) + C3'))
  const topo = topologicalSort(
    new Map([
      ['a', new Set(['b', 'c'])],
      ['b', new Set(['d'])],
      ['c', new Set(['d'])],
      ['x', new Set(['y'])],
      ['y', new Set(['x'])],
    ]),
    ['a', 'b', 'c', 'd', 'x', 'y'],
  )

  const fixedNow = () => new Date('2026-06-15T12:30:00.000Z')
  const sheet = new Sheet()
  sheet.setValue('A1', 10)
  sheet.setValue('A2', 20)
  sheet.setValue('A3', 30)
  sheet.setValue('B1', 'apple')
  sheet.setValue('B2', 'apricot')
  sheet.setValue('B3', 'banana')
  sheet.setFormula('C1', '=SUM(A1:A3)')
  sheet.setFormula('C2', '=C1 * 2')
  const beforeUpdate = [sheet.getValue('C1'), sheet.getValue('C2'), sheet.getFormula('C1')]
  sheet.setValue('A1', 100)
  const afterUpdate = [sheet.getValue('C1'), sheet.getValue('C2')]

  const exprs = [
    '=2 ^ 3 ^ 2',
    '=50% + 0.25',
    '="hello" & " " & 42',
    '=AVERAGE(A1:A3)',
    '=AVG(10, 20, 30)',
    '=MIN(A1:A3)',
    '=MAX(A1:A3)',
    '=COUNT(A1:B3)',
    '=COUNTA(A1:B3)',
    '=COUNTIF(A1:A3, ">25")',
    '=COUNTIF(B1:B3, "ap*")',
    '=SUMIF(B1:B3, "ap*", A1:A3)',
    '=IF(A2>10, "yes", "no")',
    '=AND(TRUE, 1, "TRUE")',
    '=OR(FALSE, 0, TRUE)',
    '=NOT(FALSE)',
    '=IFS(FALSE, 1, A2=20, 2, TRUE, 3)',
    '=SWITCH("b", "a", 1, "b", 2, 99)',
    '=IFERROR(1/0, "safe")',
    '=ISERROR(1/0)',
    '=ISNUMBER(A1)',
    '=ISBLANK(Z99)',
    '=CONCAT("A", "-", 1, TRUE)',
    '=LEFT("hello", 2)',
    '=RIGHT("hello", 2)',
    '=MID("abcdef", 2, 3)',
    '=LEN("hello")',
    '=TRIM("  a   b  ")',
    '=UPPER("Abc")',
    '=LOWER("AbC")',
    '=SUBSTITUTE("a-b-a", "a", "x")',
    '=SUBSTITUTE("a-b-a", "a", "x", 2)',
    '=ROUND(3.14159, 2)',
    '=ROUND(-1.5, 0)',
    '=ABS(-7.5)',
    '=MOD(-7, 3)',
    '=POWER(2, 10)',
    '=SQRT(81)',
    '=INT(3.9)',
    '=CEILING(2.1, 0.5)',
    '=FLOOR(2.9, 0.5)',
    '=YEAR(DATE(2026, 6, 15))',
    '=MONTH(DATE(2026, 6, 15))',
    '=DAY(DATE(2026, 6, 15))',
    '=TODAY()',
    '=NOW()',
    '=DATEDIFF(DATE(2024, 1, 15), DATE(2026, 6, 10), "Y")',
    '=DATEDIFF(DATE(2024, 1, 15), DATE(2026, 6, 10), "M")',
    '=DATEDIFF(DATE(2026, 6, 1), DATE(2026, 6, 15), "D")',
    '=1/0',
    '=UNKNOWNFN(1)',
    '=SQRT(-1)',
  ].map((f) => sheet.evaluateFormula(f, { now: fixedNow }))

  // Circular reference
  sheet.setFormula('D1', '=D2 + 1')
  sheet.setFormula('D2', '=D1 + 1')
  const circ = [sheet.getValue('D1'), sheet.getValue('D2')]

  // Clear and recompute
  sheet.clear('A1')
  const afterClear = [sheet.getValue('A1'), sheet.getValue('C1'), sheet.getValue('C2')]

  // Stateless evaluate
  const stateless = evaluate(parseFormula('=A1 * 1.1'), (c) =>
    c.col === 0 && c.row === 0 ? 50 : null,
  )

  console.log(
    JSON.stringify(
      normalize({
        refs,
        tokens,
        ast,
        astRefs,
        topo: { order: topo.order, cycle: [...topo.cycle].sort() },
        beforeUpdate,
        afterUpdate,
        exprs,
        circ,
        afterClear,
        stateless,
      }),
    ),
  )
} else if (kind === 'git-workspace') {
  const exec = async (args, opts = {}) => {
    const r = spawnSync('git', args, {
      cwd: opts.cwd ?? tmpdir(),
      encoding: 'utf8',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    })
    return { stdout: r.stdout ?? '', stderr: r.stderr ?? '', exitCode: r.status ?? 1 }
  }
  const run = (args, cwd) => {
    const r = spawnSync('git', args, {
      cwd: cwd ?? tmpdir(),
      encoding: 'utf8',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    })
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`)
    return r.stdout.trim()
  }

  const base = mkdtempSync(join(tmpdir(), 'gitws-ref-'))
  try {
    const ws = join(base, 'ws')
    const archiveDir = join(base, 'archive')
    const scratchDir = join(base, 'scratch')
    const externalRemote = join(base, 'external-origin.git')
    mkdirSync(ws, { recursive: true })
    mkdirSync(archiveDir, { recursive: true })
    mkdirSync(scratchDir, { recursive: true })

    // External bare remote
    run(['init', '--bare', '-b', 'main', externalRemote])

    // Root repo pushed to external remote
    run(['init', '-b', 'main', ws])
    run(['config', 'user.name', 'Test'], ws)
    run(['config', 'user.email', 'test@example.com'], ws)
    writeFileSync(join(ws, '.gitignore'), 'api/\nmirror.git/\nempty-mirror.git/\nnode_modules/\n')
    writeFileSync(join(ws, 'README.md'), 'root\n')
    run(['add', '-A'], ws)
    run(['commit', '-m', 'init root'], ws)
    run(['remote', 'add', 'origin', externalRemote], ws)
    run(['push', '-u', 'origin', 'main'], ws)

    // Nested repo `api` with status.showUntrackedFiles=no + failing prepare-commit-msg hook + dirty untracked file
    const apiDir = join(ws, 'api')
    mkdirSync(apiDir, { recursive: true })
    run(['init', '-b', 'main', apiDir])
    run(['config', 'user.name', 'Test'], apiDir)
    run(['config', 'user.email', 'test@example.com'], apiDir)
    writeFileSync(join(apiDir, 'index.ts'), 'export const x = 1\n')
    run(['add', '-A'], apiDir)
    run(['commit', '-m', 'init api'], apiDir)
    run(['config', 'status.showUntrackedFiles', 'no'], apiDir)
    const hookFile = join(apiDir, '.git', 'hooks', 'prepare-commit-msg')
    writeFileSync(hookFile, '#!/bin/sh\nexit 1\n')
    chmodSync(hookFile, 0o755)
    writeFileSync(join(apiDir, 'new-feature.ts'), 'export const y = 2\n')

    // In-workspace bare mirror + empty bare mirror
    const mirrorDir = join(ws, 'mirror.git')
    run(['init', '--bare', '-b', 'main', mirrorDir])
    run(['remote', 'add', 'localmirror', mirrorDir], apiDir)
    run(['push', 'localmirror', 'main'], apiDir)
    const emptyMirrorDir = join(ws, 'empty-mirror.git')
    run(['init', '--bare', '-b', 'main', emptyMirrorDir])

    // Skipped dir containing a repo
    const vendored = join(ws, 'node_modules', 'vendored')
    mkdirSync(vendored, { recursive: true })
    run(['init', '-b', 'main', vendored])

    const discovered = await discoverRepos(exec, ws)
    const headExternal = await headOnRemote(exec, ws, 'origin', { workspaceRoot: ws })
    const headInWorkspace = await headOnRemote(exec, apiDir, 'localmirror', { workspaceRoot: ws })
    const headInWorkspaceNoRoot = await headOnRemote(exec, apiDir, 'localmirror')

    const cleanCheckpoint = await checkpointRepo(exec, ws, 'chore: checkpoint')
    const apiCheckpointSha = await checkpointRepo(exec, apiDir, 'chore: checkpoint')
    const bareCheckpointErr = await captureErr(() => checkpointRepo(exec, mirrorDir, 'chore: bare'))

    const rootBundle = join(archiveDir, 'root.bundle')
    const apiBundle = join(archiveDir, 'api.bundle')
    const mirrorBundle = join(archiveDir, 'mirror.bundle')
    const vendoredBundle = join(archiveDir, 'vendored.bundle')
    await bundleRepo(exec, ws, rootBundle)
    await bundleRepo(exec, apiDir, apiBundle)
    await bundleRepo(exec, mirrorDir, mirrorBundle)
    const emptyBareErr = await captureErr(() =>
      bundleRepo(exec, emptyMirrorDir, join(archiveDir, 'empty.bundle')),
    )

    const verifyHeaderOk = await verifyBundle(exec, apiBundle, join(base, 'verify-hdr'))
    const verifyRestorableOk = await verifyBundleRestorable(
      exec,
      apiBundle,
      join(base, 'verify-rest'),
    )
    const truncatedBundle = join(archiveDir, 'truncated.bundle')
    writeFileSync(truncatedBundle, '# v2 git bundle\n\n')
    const verifyTruncatedRestorable = await verifyBundleRestorable(
      exec,
      truncatedBundle,
      join(base, 'verify-trunc'),
    )

    const conflictRestoreErr = await captureErr(() =>
      restoreRepo(exec, apiBundle, join(base, 'conflict-dest'), {
        headBranch: 'main',
        detachedHead: true,
      }),
    )

    // Empty vendored repo has no commits so isProvablyEmptyRepo allows omitting it!
    const reportOk = await verifyWorkspaceReconstruction(
      exec,
      ws,
      [
        { repoPath: '.', bundlePath: rootBundle },
        { repoPath: 'api', bundlePath: apiBundle },
        { repoPath: 'mirror.git', bundlePath: mirrorBundle },
      ],
      scratchDir,
    )

    // Dirty api again and verify gate catches uncommitted-work
    writeFileSync(join(apiDir, 'unsaved.txt'), 'unsaved\n')
    const scratchDir2 = join(base, 'scratch2')
    mkdirSync(scratchDir2, { recursive: true })
    const reportDirty = await verifyWorkspaceReconstruction(
      exec,
      ws,
      [
        { repoPath: '.', bundlePath: rootBundle },
        { repoPath: 'api', bundlePath: apiBundle },
        { repoPath: 'mirror.git', bundlePath: mirrorBundle },
      ],
      scratchDir2,
    )

    console.log(
      JSON.stringify(
        normalize({
          constants: { DEFAULT_SKIP_DIRS, UNREADABLE_REASONS, RECONSTRUCTION_MISMATCH_KINDS },
          discoveredRepos: discovered.repos.map((r) => ({
            path: r.path,
            branch: r.branch,
            bare: r.bare,
            dirty: r.dirty,
            hasHeadSha: r.headSha !== null,
            headOnRemoteTrackingRef: r.headOnRemoteTrackingRef,
            remotesContainingHead: r.remotesContainingHead,
            remoteNames: r.remotes.map((rem) => rem.name),
          })),
          unreadablePathsAndPrefixes: discovered.unreadable.map((u) => ({
            path: u.path,
            prefix: u.reason.split(':')[0],
          })),
          headExternal,
          headInWorkspace,
          headInWorkspaceNoRoot,
          cleanCheckpoint,
          apiCheckpointCommitted:
            typeof apiCheckpointSha === 'string' && apiCheckpointSha.length === 40,
          bareCheckpointErrContains:
            bareCheckpointErr?.message.includes('BARE repository') ?? false,
          emptyBareErrContains: emptyBareErr?.message.includes('EMPTY BARE repository') ?? false,
          verifyHeaderOk,
          verifyRestorableOk,
          verifyTruncatedRestorable,
          conflictRestoreErrContains:
            conflictRestoreErr?.message.includes('only one may be given') ?? false,
          reportOk,
          reportDirty: {
            ok: reportDirty.ok,
            checkedRepos: reportDirty.checkedRepos,
            mismatchKinds: reportDirty.mismatches.map((m) => ({ kind: m.kind, path: m.path })),
          },
        }),
      ),
    )
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
} else if (kind === 'leaderboard') {
  const now = new Date('2026-06-17T14:00:00.000Z') // Wednesday
  const windows = {
    daily: resolveWindow('daily', now),
    weekly: resolveWindow('weekly', now),
    monthly: resolveWindow('monthly', now),
    allTime: resolveWindow('all-time', now),
    custom: resolveWindow({
      start: new Date('2026-06-01T00:00:00.000Z'),
      end: new Date('2026-06-10T00:00:00.000Z'),
    }),
  }
  const windowChecks = [
    isInWindow(new Date('2026-06-17T00:00:00.000Z'), windows.daily),
    isInWindow(new Date('2026-06-18T00:00:00.000Z'), windows.daily),
    isInWindow(new Date('2026-06-16T23:59:59.999Z'), windows.daily),
  ]
  const windowErrors = {
    badCustom: await captureErr(() =>
      resolveWindow({
        start: new Date('2026-06-10T00:00:00Z'),
        end: new Date('2026-06-01T00:00:00Z'),
      }),
    ),
    unknown: await captureErr(() => resolveWindow('yearly', now)),
  }

  const events = [
    { user_id: 'u-bob', value: 50, when: new Date('2026-06-17T08:00:00.000Z') },
    { user_id: 'u-alice', value: 20, when: new Date('2026-06-17T06:00:00.000Z') },
    { user_id: 'u-alice', value: 30, when: new Date('2026-06-17T10:00:00.000Z') },
    { user_id: 'u-carol', value: 90, when: new Date('2026-06-17T07:00:00.000Z') },
    { user_id: 'u-dave', value: 10, when: new Date('2026-06-17T09:00:00.000Z') },
    { user_id: 'u-old', value: 500, when: new Date('2026-06-15T09:00:00.000Z') },
    {
      user_id: 'u-scoped',
      value: 999,
      when: new Date('2026-06-17T09:00:00.000Z'),
      scopeKey: 'class-1',
    },
  ]

  const pure = {
    sumEarliest: computeLeaderboard({
      events,
      options: { metric: 'xp', window: 'daily', now, tieBreak: 'earliest' },
    }),
    sumUserId: computeLeaderboard({
      events,
      options: { metric: 'xp', window: 'daily', now, tieBreak: 'user_id' },
    }),
    max: computeLeaderboard({
      events,
      options: { metric: 'xp', window: 'daily', now, tieBreak: 'user_id' },
      aggregation: 'max',
    }),
    count: computeLeaderboard({
      events,
      options: { metric: 'xp', window: 'daily', now, tieBreak: 'user_id' },
      aggregation: 'count',
    }),
    latest: computeLeaderboard({
      events,
      options: { metric: 'xp', window: 'daily', now, tieBreak: 'user_id' },
      aggregation: 'latest',
    }),
    scoped: computeLeaderboard({
      events,
      options: { metric: 'xp', window: 'daily', now, scopeKey: 'class-1' },
    }),
    paged: computeLeaderboard({
      events,
      options: { metric: 'xp', window: 'daily', now, tieBreak: 'earliest', offset: 1, limit: 2 },
    }),
    negLimitErr: await captureErr(() =>
      computeLeaderboard({ events, options: { metric: 'xp', window: 'daily', now, limit: -1 } }),
    ),
  }

  // Persistence service via DataStore
  const store = makeInMemoryStore()
  setStore(store)
  await recordMetric('u-1', 'xp', 40, new Date('2026-06-17T05:00:00.000Z'))
  await recordMetric('u-2', 'xp', 60, new Date('2026-06-17T06:00:00.000Z'))
  await recordMetric('u-1', 'xp', 20, new Date('2026-06-17T07:00:00.000Z'))
  await recordMetric('u-3', 'xp', 100, new Date('2026-06-17T07:00:00.000Z'), 'cohort-a')

  const svcGlobal = await getLeaderboard({
    metric: 'xp',
    window: 'daily',
    now,
    tieBreak: 'earliest',
  })
  const svcScoped = await getLeaderboard({
    metric: 'xp',
    window: 'daily',
    now,
    scopeKey: 'cohort-a',
  })
  const svcRollup = await rollupLeaderboard({
    metric: 'xp',
    window: 'daily',
    now,
    tieBreak: 'earliest',
  })
  const rollupRows = await store.findMany('leaderboard_rollups', {
    where: [{ field: 'metric', operator: '=', value: 'xp' }],
  })
  await deleteEvents('xp', 'cohort-a')
  const svcScopedAfterDelete = await getLeaderboard({
    metric: 'xp',
    window: 'daily',
    now,
    scopeKey: 'cohort-a',
  })
  const svcGlobalStillThere = await getLeaderboard({
    metric: 'xp',
    window: 'daily',
    now,
    tieBreak: 'earliest',
  })
  const nonFiniteErr = await captureErr(() => recordMetric('u-1', 'xp', Number.POSITIVE_INFINITY))

  console.log(
    JSON.stringify(
      normalize({
        windows,
        windowChecks,
        windowErrors,
        pure,
        svcGlobal,
        svcScoped,
        svcRollup,
        rollupCount: rollupRows.length,
        svcScopedAfterDelete,
        svcGlobalStillThere,
        nonFiniteErr,
      }),
    ),
  )
} else if (kind === 'openapi') {
  const pathNorms = [normalizePath('/users/:id/posts/:post_id'), normalizePath('/users/{id}')]
  const jsonSchemaChecks = [
    isJsonSchema({ type: 'string' }),
    isJsonSchema({ $ref: '#/components/schemas/User' }),
    isJsonSchema({ enum: ['a', 'b'] }),
    isJsonSchema({ const: 1 }),
    isJsonSchema([]),
    isJsonSchema('nope'),
  ]

  const missingInfoErr = await captureErr(() =>
    defineOpenApi({ info: { title: '', version: '1.0.0' } }),
  )

  const doc = defineOpenApi({
    info: { title: 'Demo API', version: '1.2.3', description: 'Test spec' },
    components: {
      schemas: {
        User: {
          type: 'object',
          required: ['email', 'role'],
          additionalProperties: false,
          properties: {
            email: { type: 'string', minLength: 5, pattern: '^[^@]+@[^@]+$' },
            role: { type: 'string', enum: ['admin', 'member'] },
            age: { type: 'integer', minimum: 18, maximum: 120 },
          },
        },
        'Slash/Name~1': { type: 'string', const: 'ok' },
      },
    },
  })

  const refResolved = [
    resolveRef(doc, '#/components/schemas/User')?.type ?? null,
    resolveRef(doc, '#/components/schemas/Slash~1Name~01')?.const ?? null,
    resolveRef(doc, '#/missing/path') ?? null,
    resolveRef(doc, 'external.json#/foo') ?? null,
  ]

  const route = {
    method: 'post',
    path: '/orgs/:orgId/users',
    summary: 'Create user',
    operationId: 'createOrgUser',
    tags: ['users'],
    request: {
      params: {
        type: 'object',
        required: ['orgId'],
        properties: { orgId: { type: 'string', minLength: 2, description: 'Organization ID' } },
      },
      query: {
        type: 'object',
        properties: { dryRun: { type: 'string', enum: ['true', 'false'] } },
      },
      headers: {
        type: 'object',
        required: ['x-request-id'],
        properties: { 'x-request-id': { type: 'string', minLength: 3 } },
      },
      body: { $ref: '#/components/schemas/User' },
      bodyDescription: 'User payload',
    },
    response: {
      201: { type: 'object', properties: { id: { type: 'string' } } },
      204: { description: 'No Content' },
    },
  }

  const op = routeToOperation(route)
  annotateOperation(route, op, doc)
  addRouteToDoc(doc, route, op)

  const validRes = validateRequest(op, {
    params: { orgId: 'org-1' },
    query: { dryRun: 'true' },
    headers: { 'x-request-id': 'req-123' },
    body: { email: 'ada@example.com', role: 'admin', age: 30 },
  })
  const invalidRes = validateRequest(op, {
    params: { orgId: 'x' },
    query: { dryRun: 'maybe' },
    headers: {},
    body: { email: 'bad', role: 'guest', age: 12, extra: true },
  })

  // Test anyOf / oneOf / allOf / unresolved $ref
  const comboOp = routeToOperation({
    method: 'post',
    path: '/combo',
    request: {
      body: {
        type: 'object',
        properties: {
          a: { anyOf: [{ type: 'string' }, { type: 'integer' }] },
          b: {
            oneOf: [
              { type: 'number', minimum: 0 },
              { type: 'number', maximum: 10 },
            ],
          },
          c: { $ref: '#/components/schemas/DoesNotExist' },
        },
      },
    },
  })
  annotateOperation({ method: 'post', path: '/combo' }, comboOp, doc)
  const comboInvalid = validateRequest(comboOp, { body: { a: true, b: 5, c: 'x' } })

  // Handler
  const invokeHandler = (method) => {
    const handler = createOpenApiHandler(doc)
    const headers = {}
    let status = 200
    let body = ''
    handler(
      { method },
      {
        setHeader(k, v) {
          headers[k] = v
        },
        status(code) {
          status = code
          return this
        },
        send(b) {
          body = typeof b === 'string' ? b : JSON.stringify(b)
        },
      },
    )
    return { status, headers, body }
  }

  const hGet = invokeHandler('GET')
  const hHead = invokeHandler('HEAD')
  const hPost = invokeHandler('POST')

  console.log(
    JSON.stringify(
      normalize({
        pathNorms,
        jsonSchemaChecks,
        missingInfoErr,
        refResolved,
        doc,
        validRes,
        invalidRes,
        comboInvalid,
        hGet: {
          status: hGet.status,
          headers: hGet.headers,
          parsedOpenapi: JSON.parse(hGet.body).openapi,
        },
        hHead,
        hPost,
      }),
    ),
  )
} else if (kind === 'realtime-rooms') {
  const store = makeInMemoryStore()
  setStore(store)

  const messageListeners = []
  const broadcasts = []
  setRealtimeProvider({
    createRoom: async () => ({ id: 'r', name: 'r', clients: [] }),
    joinRoom: async () => {},
    leaveRoom: async () => {},
    broadcast: async (room, event, data) => {
      broadcasts.push({ room, event, data })
      for (const fn of messageListeners) {
        fn(room, 'server', event, data)
      }
    },
    sendTo: async () => {},
    onMessage: (fn) => {
      messageListeners.push(fn)
    },
    onConnection: () => {},
    onDisconnection: () => {},
    getPresence: async () => [],
    getRooms: async () => [],
    close: async () => {},
  })

  const errors = {
    notFound: new RoomNotFoundError('r-missing').message,
    capacity: new RoomCapacityExceededError('r-full', 2).message,
    joinCode: new InvalidJoinCodeError('r-priv').message,
    unauthMember: new UnauthorizedRoomActionError('r-1', 'u-out').message,
    unauthHost: new UnauthorizedRoomActionError('r-1', 'u-guest', 'host').message,
  }

  const badCapErr = await captureErr(() =>
    createRoom({ kind: 'quiz', ownerId: 'u-host', capacity: 0 }),
  )
  const room = await createRoom({
    id: 'room-1',
    kind: 'quiz-session',
    ownerId: 'u-host',
    capacity: 2,
    joinCode: 'SECRET',
  })
  const wrongCodeErr = await captureErr(() => joinRoom('room-1', 'u-guest', 'WRONG'))
  const missingRoomErr = await captureErr(() => joinRoom('nope', 'u-guest'))

  const guest1 = await joinRoom('room-1', 'u-guest', 'SECRET')
  const guest1Again = await joinRoom('room-1', 'u-guest', 'SECRET')
  const fullErr = await captureErr(() => joinRoom('room-1', 'u-third', 'SECRET'))

  const membersBeforeLeave = await listMembers('room-1')
  const hostCanHost = await assertCanAct('room-1', 'u-host', 'host')
  const guestCanGuest = await assertCanAct('room-1', 'u-guest', 'guest')
  const guestCannotHost = await captureErr(() => assertCanAct('room-1', 'u-guest', 'host'))
  const outsiderCannotAct = await captureErr(() => assertCanAct('room-1', 'u-outsider'))

  const received = []
  const unsub1 = subscribe('room-1', (ev) =>
    received.push({
      sub: 1,
      roomId: ev.roomId,
      kind: ev.kind,
      payload: ev.payload,
      sentAt: ev.sentAt.toISOString(),
    }),
  )
  const unsub2 = subscribe('room-1', (ev) =>
    received.push({
      sub: 2,
      roomId: ev.roomId,
      kind: ev.kind,
      payload: ev.payload,
      sentAt: ev.sentAt.toISOString(),
    }),
  )
  const sentAt = new Date('2026-06-17T12:00:00.000Z')
  const b1 = await broadcast('room-1', { kind: 'question-asked', payload: { qid: 1 }, sentAt })
  unsub1()
  unsub1() // idempotent
  const b2 = await broadcast('room-1', {
    kind: 'answer-revealed',
    payload: { answer: 'A' },
    sentAt,
  })
  unsub2()

  await leaveRoom('room-1', 'u-guest')
  const membersAfterLeave = await listMembers('room-1')
  await closeRoom('room-1')
  const afterCloseJoinErr = await captureErr(() => joinRoom('room-1', 'u-guest', 'SECRET'))

  console.log(
    JSON.stringify(
      normalize({
        channel: channelFor('room-1'),
        errors,
        badCapErr,
        room: {
          id: room.id,
          kind: room.kind,
          ownerId: room.ownerId,
          capacity: room.capacity,
          joinCode: room.joinCode,
          isPublic: room.isPublic,
        },
        wrongCodeErr,
        missingRoomErr,
        guest1: { roomId: guest1.roomId, userId: guest1.userId, role: guest1.role },
        guest1AgainRole: guest1Again.role,
        fullErr,
        membersBeforeLeave: membersBeforeLeave.map((m) => ({
          roomId: m.roomId,
          userId: m.userId,
          role: m.role,
        })),
        hostCanHostRole: hostCanHost.role,
        guestCanGuestRole: guestCanGuest.role,
        guestCannotHost,
        outsiderCannotAct,
        listenerCount: messageListeners.length,
        b1: {
          roomId: b1.roomId,
          kind: b1.kind,
          payload: b1.payload,
          sentAt: b1.sentAt.toISOString(),
        },
        b2: {
          roomId: b2.roomId,
          kind: b2.kind,
          payload: b2.payload,
          sentAt: b2.sentAt.toISOString(),
        },
        received,
        membersAfterLeave: membersAfterLeave.map((m) => ({
          roomId: m.roomId,
          userId: m.userId,
          role: m.role,
        })),
        afterCloseJoinErr,
      }),
    ),
  )
} else {
  throw new Error(`Unknown kind: ${kind}`)
}
