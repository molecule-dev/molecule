import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import {
  createDatabasePool as createD1Pool,
  createProvider as createD1Store,
  sqlCapabilities as d1Caps,
} from '@molecule/api-database-d1'
import {
  createStore as createDuckdbStore,
  isIdempotencyError as isDuckdbIdemp,
  sqlCapabilities as duckdbCaps,
  translateDdlToDuckdb,
  UnsupportedSqlFeatureError,
} from '@molecule/api-database-duckdb'
import {
  chooseConnectionString,
  createPool as createMotherduckPool,
  createStore as createMotherduckStore,
  resolveToken,
  sqlCapabilities as motherduckCaps,
} from '@molecule/api-database-motherduck'
import {
  chooseDataDir,
  createPool as createPglitePool,
  createStore as createPgliteStore,
  isIdempotencyError as isPgliteIdemp,
  sqlCapabilities as pgliteCaps,
} from '@molecule/api-database-pglite'
import { createProjectArchiveProvider } from '@molecule/api-project-archive-object-storage'
import {
  createD1ExternalStateProvider,
  KIND as D1_KIND,
} from '@molecule/api-project-archive-external-state-d1'
import {
  createDuckdbExternalStateProvider,
  KIND as DUCKDB_KIND,
} from '@molecule/api-project-archive-external-state-duckdb'
import {
  createMotherduckExternalStateProvider,
  KIND as MOTHERDUCK_KIND,
} from '@molecule/api-project-archive-external-state-motherduck'
import {
  canonicalCounts,
  createPgliteExternalStateProvider,
  DUMP_FORMAT,
  KIND as PGLITE_KIND,
  sha256Hex,
} from '@molecule/api-project-archive-external-state-pglite'

const kind = process.argv[2]
const normalize = (v) => JSON.parse(JSON.stringify(v))

if (kind === 'database-d1') {
  const executed = []
  const fakeDb = {
    prepare(sql) {
      return {
        bind(...values) {
          return {
            async all() {
              executed.push({ sql, values })
              if (sql.includes('FAIL_ME')) throw new Error('syntax boom')
              if (sql.includes('pragma_table_info')) return { results: [{ type: 'TEXT', pk: 1 }] }
              if (sql.includes('COUNT(*)')) return { results: [{ count: 2 }] }
              if (sql.startsWith('DELETE')) return { results: [], meta: { changes: 1 } }
              return { results: [{ id: 'r1', name: 'Alice' }], meta: { changes: 1 } }
            },
            async run() {
              return { results: [], meta: { changes: 1 } }
            },
          }
        },
      }
    },
  }

  const pool = createD1Pool({ database: fakeDb })
  const rawRes = await pool.query('SELECT * FROM items WHERE b = $2 AND a = $1', ['first', true])
  const store = createD1Store({ database: fakeDb })
  const found = await store.findMany('items', {
    where: [
      { field: 'status', operator: 'in', value: ['open', 'closed'] },
      { field: 'title', operator: 'ilike', value: '50%_off' },
      { field: 'deleted_at', operator: 'is_null' },
    ],
    select: ['id', 'name'],
    orderBy: [{ field: 'name', direction: 'desc' }],
    limit: 20,
    offset: 5,
  })
  const created = await store.create('items', { id: 'r1', name: 'Alice', meta: { a: 1 } })
  const updated = await store.updateById('items', 'r1', { name: 'Bob' })
  const deleted = await store.deleteById('items', 'r1')
  const cnt = await store.count('items', [{ field: 'status', operator: 'in', value: [] }])

  let ctxErr = ''
  try {
    await pool.query('SELECT FAIL_ME')
  } catch (e) {
    ctxErr = e.message
  }

  console.log(
    JSON.stringify(
      normalize({
        caps: d1Caps,
        hasTransaction: pool.transaction !== undefined,
        rawRes,
        found,
        created,
        updated,
        deleted,
        cnt,
        ctxErr,
        executed,
      }),
    ),
  )
} else if (kind === 'database-duckdb') {
  const ddlInput = [
    "CREATE TABLE items (id UUID PRIMARY KEY, meta JSONB, note TEXT DEFAULT 'jsonb');",
    'CREATE INDEX idx_items_meta ON items USING gin (meta) WHERE meta IS NOT NULL;',
    'CREATE UNIQUE INDEX idx_items_slug ON items (slug, tenant_id) WHERE deleted_at IS NULL;',
  ].join('\n')
  const translated = translateDdlToDuckdb(ddlInput)

  let fkErr = null
  try {
    translateDdlToDuckdb('CREATE TABLE child (pid UUID REFERENCES parent(id) ON DELETE CASCADE);', {
      source: '0002_child.sql',
    })
  } catch (e) {
    if (e instanceof UnsupportedSqlFeatureError) {
      fkErr = { feature: e.feature, detail: e.detail, source: e.source, message: e.message }
    }
  }

  const executed = []
  const fakePool = {
    async query(sql, values = []) {
      executed.push({ sql, values })
      if (sql.includes('information_schema.columns')) {
        return { rows: [{ column_name: 'meta' }], rowCount: 1 }
      }
      if (sql.includes('COUNT(*)')) return { rows: [{ count: 3 }], rowCount: 1 }
      return { rows: [{ id: 'd1', meta: '{"k":1}' }], rowCount: 1 }
    },
    async connect() {
      throw new Error('unused')
    },
    async end() {},
  }
  const store = createDuckdbStore(fakePool)
  const found = await store.findMany('items', {
    where: [
      { field: 'name', operator: 'ilike', value: 'foo_bar' },
      { field: 'tag', operator: 'not_in', value: [] },
    ],
    orderBy: [{ field: 'id', direction: 'asc' }],
    limit: 10,
  })
  const created = await store.create('items', { id: 'd1', name: 'X' })
  const cnt = await store.count('items')

  console.log(
    JSON.stringify(
      normalize({
        caps: duckdbCaps,
        translated,
        fkErr,
        idempTrue: isDuckdbIdemp(
          new Error('Catalog Error: Table with name "items" already exists!'),
        ),
        idempFalse: isDuckdbIdemp(new Error('Binder Error: column not found')),
        found,
        created,
        cnt,
        executed,
      }),
    ),
  )
} else if (kind === 'database-motherduck') {
  const prevTok = process.env.MOTHERDUCK_TOKEN
  const prevLower = process.env.motherduck_token
  const prevDb = process.env.MOTHERDUCK_DATABASE
  delete process.env.MOTHERDUCK_TOKEN
  delete process.env.motherduck_token
  delete process.env.MOTHERDUCK_DATABASE

  let missingTokErr = ''
  try {
    const p = createMotherduckPool()
    await p.query('SELECT 1')
  } catch (e) {
    missingTokErr = e.message
  }

  const executed = []
  const fakePool = {
    async query(sql, values = []) {
      executed.push({ sql, values })
      if (sql.includes('information_schema.columns')) return { rows: [], rowCount: 0 }
      return { rows: [{ id: 'm1', title: 'MD' }], rowCount: 1 }
    },
    async connect() {
      throw new Error('unused')
    },
    async end() {},
  }
  const store = createMotherduckStore(fakePool)
  const row = await store.findById('notes', 'm1')

  if (prevTok !== undefined) process.env.MOTHERDUCK_TOKEN = prevTok
  if (prevLower !== undefined) process.env.motherduck_token = prevLower
  if (prevDb !== undefined) process.env.MOTHERDUCK_DATABASE = prevDb

  console.log(
    JSON.stringify(
      normalize({
        caps: motherduckCaps,
        connDefault: chooseConnectionString(),
        connExplicit: chooseConnectionString({ connectionString: 'md:analytics' }),
        tokExplicit: resolveToken({ token: 'tok_abc' }),
        tokMissing: resolveToken() ?? null,
        missingTokStartsWith: missingTokErr.startsWith('MOTHERDUCK_TOKEN is not set'),
        row,
        executed,
      }),
    ),
  )
} else if (kind === 'database-pglite') {
  const executed = []
  const fakePool = {
    async query(sql, values = []) {
      executed.push({ sql, values })
      if (sql.includes("column_name = 'id'")) return { rows: [{ '?column?': 1 }], rowCount: 1 }
      if (sql.includes("data_type IN ('json', 'jsonb')"))
        return { rows: [{ column_name: 'payload' }], rowCount: 1 }
      if (values[0] === 'not-a-uuid') {
        const err = new Error('invalid input syntax for type uuid: "not-a-uuid"')
        err.code = '22P02'
        throw err
      }
      return { rows: [{ id: 'p1', payload: { a: 1 } }], rowCount: 1 }
    },
    async connect() {
      throw new Error('unused')
    },
    async end() {},
  }
  const store = createPgliteStore(fakePool)
  const created = await store.create('docs', { id: 'p1', payload: { a: 1 } })
  const found = await store.findMany('docs', {
    where: [
      { field: 'tag', operator: 'in', value: ['a', 'b'] },
      { field: 'title', operator: 'ilike', value: '100%' },
    ],
    orderBy: [{ field: 'id', direction: 'desc' }],
    limit: 5,
    offset: 2,
  })
  const badUuid = await store.findById('docs', 'not-a-uuid')

  console.log(
    JSON.stringify(
      normalize({
        caps: pgliteCaps,
        dataDirExplicit: chooseDataDir({ dataDir: 'memory://' }),
        idempCode: isPgliteIdemp(Object.assign(new Error('relation exists'), { code: '42P07' })),
        idempPk: isPgliteIdemp(
          Object.assign(new Error('multiple primary keys for table "t" are not allowed'), {
            code: '42P16',
          }),
        ),
        idempOther42P16: isPgliteIdemp(
          Object.assign(new Error('cannot drop column'), { code: '42P16' }),
        ),
        created,
        found,
        badUuid,
        executed,
      }),
    ),
  )
} else if (kind === 'project-archive-object-storage') {
  const bucket = new Map()
  let seq = 1
  const uploads = {
    upload(_field, stream, _info, onError) {
      const id = `obj_${seq++}`
      const chunks = []
      const uploadPromise = new Promise((resolve, reject) => {
        stream.on('data', (c) => chunks.push(Buffer.from(c)))
        stream.on('end', () => {
          bucket.set(id, Buffer.concat(chunks))
          resolve()
        })
        stream.on('error', (err) => {
          onError?.(err)
          reject(err)
        })
      })
      return { id, uploadPromise }
    },
    async getFile(id) {
      const buf = bucket.get(id)
      return buf ? Readable.from([buf]) : null
    },
    async deleteFile(id) {
      bucket.delete(id)
    },
  }

  const archiver = createProjectArchiveProvider({ uploads })
  const archived = await archiver.archive({
    projectId: 'proj-42',
    parts: [
      {
        path: 'src/index.ts',
        content: Buffer.from('export const x = 1\n'),
        mode: 0o644,
        kind: 'source',
        meta: { lang: 'ts' },
      },
      {
        path: 'bin/run.sh',
        content: Buffer.from('#!/bin/sh\necho hi\n'),
        mode: 0o4755,
        kind: 'script',
      },
    ],
    metadata: { env: 'prod', branch: 'main' },
    requiredPaths: ['src/index.ts'],
  })
  const rawTarGzBase64 = bucket.get(archived.storageId).toString('base64')
  const st = await archiver.status(archived.storageId)
  const restored = await archiver.restore({ projectId: 'proj-dest', storageId: archived.storageId })
  await archiver.remove(archived.storageId)
  const afterRemove = await archiver.status(archived.storageId)

  let emptyErr = ''
  try {
    await archiver.archive({ projectId: 'p', parts: [] })
  } catch (e) {
    emptyErr = e.message
  }
  let traversalErr = ''
  try {
    await archiver.archive({
      projectId: 'p',
      parts: [{ path: '../secret', content: Buffer.from('x') }],
    })
  } catch (e) {
    traversalErr = e.message
  }

  console.log(
    JSON.stringify(
      normalize({
        archived,
        rawTarGzBase64,
        status: st,
        restoredParts: restored.parts.map((p) => ({
          path: p.path,
          content: Buffer.from(p.content).toString('utf8'),
          mode: p.mode,
          kind: p.kind,
          meta: p.meta,
        })),
        afterRemove,
        emptyErr,
        traversalErr,
      }),
    ),
  )
} else if (kind === 'project-archive-external-state-d1') {
  const dir = mkdtempSync(join(tmpdir(), 'd1-ext-ref-'))
  try {
    const fakeWrangler = join(dir, 'fake-wrangler.sh')
    const logFile = join(dir, 'calls.log')
    writeFileSync(
      fakeWrangler,
      `#!/bin/sh
echo "$@" >> "${logFile}"
prev=""
for arg in "$@"; do
  if [ "$prev" = "--output" ]; then
    printf "CREATE TABLE t(id INT);\\nINSERT INTO t VALUES(1);\\n" > "$arg"
  fi
  prev="$arg"
done
`,
    )
    chmodSync(fakeWrangler, 0o755)
    const p = createD1ExternalStateProvider({
      databaseNames: () => ['app-db'],
      wranglerPath: fakeWrangler,
      wranglerArgs: ['--config', 'wrangler.toml'],
    })
    const cap = await p.capture({ projectId: 'proj-1', workDir: dir })
    const partFile = join(dir, 'restored.sql')
    writeFileSync(partFile, Buffer.from(cap.parts[0].content))
    await p.restore({
      projectId: 'proj-1',
      records: cap.records,
      partPath: () => partFile,
    })
    let badNameErr = ''
    try {
      const pBad = createD1ExternalStateProvider({ databaseNames: () => ['-bad'] })
      await pBad.capture({ projectId: 'proj-1', workDir: dir })
    } catch (e) {
      badNameErr = e.message
    }
    const calls = readFileSync(logFile, 'utf8').trim().split('\n')
    console.log(
      JSON.stringify(
        normalize({
          kind: D1_KIND,
          parts: cap.parts.map((pt) => ({
            path: pt.path,
            content: Buffer.from(pt.content).toString('utf8'),
            kind: pt.kind,
            meta: pt.meta,
          })),
          records: cap.records,
          exportArgsPrefix: calls[0].split(' --output ')[0],
          executeArgsPrefix: calls[1].split(' --file ')[0],
          badNameErr,
        }),
      ),
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
} else if (kind === 'project-archive-external-state-duckdb') {
  const dir = mkdtempSync(join(tmpdir(), 'duckdb-ext-ref-'))
  try {
    const dbPath = join(dir, 'app.duckdb')
    const walPath = `${dbPath}.wal`
    writeFileSync(dbPath, 'DUCKDB-MAIN-BYTES')
    writeFileSync(walPath, 'DUCKDB-WAL-BYTES')

    const p = createDuckdbExternalStateProvider({ databasePaths: () => [dbPath] })
    const cap = await p.capture({ projectId: 'proj-2', workDir: dir })

    const restoreDir = join(dir, 'restored')
    const restoreDb = join(restoreDir, 'app.duckdb')
    const partMap = new Map()
    for (const [i, pt] of cap.parts.entries()) {
      const f = join(dir, `part-${i}`)
      writeFileSync(f, Buffer.from(pt.content))
      partMap.set(pt.path, f)
    }
    const pRestore = createDuckdbExternalStateProvider({ databasePaths: () => [restoreDb] })
    await pRestore.restore({
      projectId: 'proj-2',
      records: cap.records.map((r) => ({
        ...r,
        id: r.id.endsWith('.wal') ? `${restoreDb}.wal` : restoreDb,
      })),
      partPath: (rel) => partMap.get(rel),
    })

    let missingErr = ''
    try {
      const pMiss = createDuckdbExternalStateProvider({
        databasePaths: () => ['/nonexistent/app.duckdb'],
      })
      await pMiss.capture({ projectId: 'proj-2', workDir: dir })
    } catch (e) {
      missingErr = e.message
    }

    console.log(
      JSON.stringify(
        normalize({
          kind: DUCKDB_KIND,
          partCount: cap.parts.length,
          partEnds: cap.parts.map((pt) => (pt.path.endsWith('.wal') ? 'wal' : 'main')),
          restoredMain: readFileSync(restoreDb, 'utf8'),
          restoredWal: readFileSync(`${restoreDb}.wal`, 'utf8'),
          missingErr,
        }),
      ),
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
} else if (kind === 'project-archive-external-state-motherduck') {
  const prevTok = process.env.MOTHERDUCK_TOKEN
  delete process.env.MOTHERDUCK_TOKEN
  const pEmpty = createMotherduckExternalStateProvider({ databases: () => [], token: 'tok_1' })
  const emptyCap = await pEmpty.capture({ projectId: 'p1', workDir: tmpdir() })

  let noTokErr = ''
  try {
    const pNoTok = createMotherduckExternalStateProvider({ databases: () => ['my_db'] })
    await pNoTok.capture({ projectId: 'p1', workDir: tmpdir() })
  } catch (e) {
    noTokErr = e.message
  }

  let dupErr = ''
  try {
    const pDup = createMotherduckExternalStateProvider({
      databases: () => ['md:my_db', 'my_db'],
      token: 'tok_1',
    })
    await pDup.capture({ projectId: 'p1', workDir: tmpdir() })
  } catch (e) {
    dupErr = e.message
  }

  let badRestoreErr = ''
  try {
    const pRes = createMotherduckExternalStateProvider({
      databases: () => ['db_a'],
      token: 'tok_1',
    })
    await pRes.restore({
      projectId: 'p1',
      records: [
        {
          kind: 'motherduck',
          id: 'db_b:schema.sql',
          part: 'database/motherduck/db_b/schema.sql',
          detail: { database: 'db_b' },
        },
      ],
      partPath: (p) => p,
    })
  } catch (e) {
    badRestoreErr = e.message
  }

  if (prevTok !== undefined) process.env.MOTHERDUCK_TOKEN = prevTok

  console.log(
    JSON.stringify(
      normalize({
        kind: MOTHERDUCK_KIND,
        emptyCap,
        noTokErr,
        dupErr,
        badRestoreErr,
      }),
    ),
  )
} else if (kind === 'project-archive-external-state-pglite') {
  const dir = mkdtempSync(join(tmpdir(), 'pglite-ext-ref-'))
  try {
    const dataDir = join(dir, 'pgdata')
    const pool = createPglitePool({ dataDir })
    await pool.exec(
      "CREATE TABLE widgets (id SERIAL PRIMARY KEY, name TEXT); INSERT INTO widgets (name) VALUES ('alpha'), ('beta');",
    )
    await pool.end()

    const p = createPgliteExternalStateProvider({ dataDirs: () => [dataDir, 'memory://'] })
    const cap = await p.capture({ projectId: 'proj-pg', workDir: dir })

    const diskRec = cap.records.find((r) => r.id === dataDir)
    const memRec = cap.records.find((r) => r.id === 'memory://')
    const dumpB64 = Buffer.from(cap.parts[0].content).toString('base64')

    let badSchemeErr = ''
    try {
      const pBad = createPgliteExternalStateProvider({ dataDirs: () => ['idb://browser-db'] })
      await pBad.capture({ projectId: 'proj-pg', workDir: dir })
    } catch (e) {
      badSchemeErr = e.message
    }

    console.log(
      JSON.stringify(
        normalize({
          kind: PGLITE_KIND,
          dumpFormat: DUMP_FORMAT,
          shaCheck: sha256Hex(new Uint8Array([1, 2, 3])),
          canonCounts: canonicalCounts({ '"public"."b"': '2', '"public"."a"': '1' }),
          diskDetailFormat: diskRec.detail.format,
          diskDetailTables: diskRec.detail.tables,
          diskDetailBytes: diskRec.detail.bytes,
          diskDetailSha256: diskRec.detail.sha256,
          memRec,
          dumpB64,
          badSchemeErr,
        }),
      ),
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
