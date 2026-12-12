import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { gzipSync } from 'node:zlib'

import { bond } from '@molecule/api-bond'
import * as extD1 from '@molecule/api-project-archive-external-state-d1'
import * as extDuckdb from '@molecule/api-project-archive-external-state-duckdb'
import * as extMotherduck from '@molecule/api-project-archive-external-state-motherduck'
import * as extMysql from '@molecule/api-project-archive-external-state-mysql'
import * as extPglite from '@molecule/api-project-archive-external-state-pglite'
import * as extPg from '@molecule/api-project-archive-external-state-postgresql'
import * as extSqlite from '@molecule/api-project-archive-external-state-sqlite'
import * as objStorage from '@molecule/api-project-archive-object-storage'

const noop = () => {}
bond('logger', { trace: noop, debug: noop, info: noop, warn: noop, error: noop })

const out = {}

async function catchErr(fn) {
  try {
    await fn()
    return null
  } catch (e) {
    return e instanceof Error ? e.message : String(e)
  }
}

function makeMemoryUploads(opts = {}) {
  const blobs = new Map()
  let seq = 0
  const uploads = {
    upload(_field, stream) {
      seq += 1
      const id = `stored-${seq}`
      const chunks = []
      const uploadPromise = new Promise((resolve, reject) => {
        stream.on('data', (c) => chunks.push(Buffer.from(c)))
        stream.on('end', () => {
          let buf = Buffer.concat(chunks)
          if (opts.corruptReadback) buf = Buffer.from('corrupt-bytes')
          blobs.set(id, buf)
          resolve()
        })
        stream.on('error', reject)
      })
      return { id, uploadPromise }
    },
    async deleteFile(id) {
      blobs.delete(id)
    },
  }
  if (!opts.noGetFile) {
    uploads.getFile = async (id) => {
      const buf = blobs.get(id)
      return buf ? Readable.from([buf]) : null
    }
  }
  return { uploads, blobs }
}

// 1. @molecule/api-project-archive-object-storage
{
  const { uploads, blobs } = makeMemoryUploads()
  const provider = objStorage.createProjectArchiveProvider({ uploads })
  const input = {
    projectId: 'proj-alpha',
    metadata: { env: 'prod', region: 'us' },
    parts: [
      {
        path: 'source/index.ts',
        content: new Uint8Array(Buffer.from('export const x = 1\n')),
        mode: 0o4755,
        kind: 'source',
        meta: { lang: 'ts', role: 'entry' },
      },
      {
        path: 'database/main.dump',
        content: new Uint8Array([0, 1, 2, 255, 10]),
        kind: 'database',
        meta: { engine: 'postgresql' },
      },
    ],
    requiredPaths: ['source/index.ts'],
  }

  const archived = await provider.archive(input)
  const artifactBase64 = blobs.get(archived.storageId).toString('base64')
  const st = await provider.status(archived.storageId)
  const restored = await provider.restore({
    projectId: 'proj-dest',
    storageId: archived.storageId,
  })
  await provider.remove(archived.storageId)
  const statusAfterRemove = await provider.status(archived.storageId)

  const corruptUploads = makeMemoryUploads({ corruptReadback: true })
  const corruptRes = await objStorage
    .createProjectArchiveProvider({ uploads: corruptUploads.uploads })
    .archive({
      projectId: 'proj-corrupt',
      parts: [{ path: 'a.txt', content: new Uint8Array(Buffer.from('hi')) }],
    })

  const noVerifyRes = await objStorage
    .createProjectArchiveProvider({ uploads: makeMemoryUploads().uploads, verifyOnArchive: false })
    .archive({
      projectId: 'proj-noverify',
      parts: [{ path: 'a.txt', content: new Uint8Array(Buffer.from('hi')) }],
    })

  const noGetRes = await objStorage
    .createProjectArchiveProvider({ uploads: makeMemoryUploads({ noGetFile: true }).uploads })
    .archive({
      projectId: 'proj-noget',
      parts: [{ path: 'a.txt', content: new Uint8Array(Buffer.from('hi')) }],
    })

  const guardErrors = {
    empty: await catchErr(() => provider.archive({ projectId: 'p', parts: [] })),
    minPartsZero: await catchErr(() =>
      provider.archive({ projectId: 'p', parts: [], minParts: 0 }),
    ),
    missingRequired: await catchErr(() =>
      provider.archive({
        projectId: 'p',
        parts: [{ path: 'a.txt', content: new Uint8Array([1]) }],
        requiredPaths: ['missing.txt'],
      }),
    ),
    traversal: await catchErr(() =>
      provider.archive({
        projectId: 'p',
        parts: [{ path: 'a/../b', content: new Uint8Array([1]) }],
      }),
    ),
    backslash: await catchErr(() =>
      provider.archive({
        projectId: 'p',
        parts: [{ path: 'config\\.env', content: new Uint8Array([1]) }],
      }),
    ),
    padded: await catchErr(() =>
      provider.archive({
        projectId: 'p',
        parts: [{ path: '.env ', content: new Uint8Array([1]) }],
      }),
    ),
    collision: await catchErr(() =>
      provider.archive({
        projectId: 'p',
        parts: [
          { path: 'Readme.md', content: new Uint8Array([1]) },
          { path: 'readme.md', content: new Uint8Array([2]) },
        ],
      }),
    ),
    emptyRemove: await catchErr(() => provider.remove('')),
    missingStorageId: await catchErr(() => provider.restore({ projectId: 'p', storageId: '' })),
  }

  out.objectStorage = {
    archived: {
      projectId: archived.projectId,
      storageId: archived.storageId,
      verified: archived.verified,
      verification: archived.verification,
      orphanCleanup: archived.orphanCleanup,
      manifest: archived.manifest,
    },
    artifactBase64,
    status: {
      projectId: st.projectId,
      storageId: st.storageId,
      archivedAt: st.archivedAt,
      bytes: st.bytes,
    },
    restored: {
      projectId: restored.projectId,
      parts: restored.parts.map((p) => ({
        path: p.path,
        mode: p.mode,
        kind: p.kind,
        meta: p.meta,
        bytes: Array.from(p.content),
      })),
    },
    statusAfterRemove,
    corruptRes: {
      verified: corruptRes.verified,
      verification: {
        downloaded: corruptRes.verification.downloaded,
        checksumMatched: corruptRes.verification.checksumMatched,
      },
      orphanCleanup: corruptRes.orphanCleanup,
      blobsRemaining: corruptUploads.blobs.size,
    },
    noVerifyRes: {
      verified: noVerifyRes.verified,
      error: noVerifyRes.verification.error,
      orphanCleanup: noVerifyRes.orphanCleanup,
    },
    noGetRes: {
      verified: noGetRes.verified,
      error: noGetRes.verification.error,
      orphanCleanup: noGetRes.orphanCleanup,
    },
    guardErrors,
  }
}

// 2. @molecule/api-project-archive-external-state-d1
{
  const root = mkdtempSync(join(tmpdir(), 'mol-ext-d1-'))
  const workDir = join(root, 'work')
  mkdirSync(workDir)
  const logFile = join(root, 'wrangler.log')
  const fakeWrangler = join(root, 'fake-wrangler')
  writeFileSync(
    fakeWrangler,
    `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n')
const outIdx = args.indexOf('--output')
if (outIdx !== -1) {
  const dbName = args[2]
  writeFileSync(args[outIdx + 1], dbName === 'empty_db' ? '' : '-- dump of ' + dbName + '\\nSELECT 1;\\n')
}
`,
  )
  chmodSync(fakeWrangler, 0o755)

  const prov = extD1.createD1ExternalStateProvider({
    databaseNames: (id) => (id === 'none' ? [] : id === 'empty' ? ['empty_db'] : ['mol_app']),
    wranglerPath: fakeWrangler,
    wranglerArgs: ['--config', 'wrangler.toml'],
    remote: false,
  })
  const emptyCap = await prov.capture({ projectId: 'none', workDir })
  const cap = await prov.capture({ projectId: 'p1', workDir })
  const extracted = join(root, 'extracted.sql')
  writeFileSync(extracted, Buffer.from(cap.parts[0].content))
  await prov.restore({ projectId: 'p1', records: cap.records, partPath: () => extracted })
  const zeroErr = await catchErr(() => prov.capture({ projectId: 'empty', workDir }))
  const badNamesErr = await catchErr(() =>
    extD1
      .createD1ExternalStateProvider({ databaseNames: () => ['-bad'], wranglerPath: fakeWrangler })
      .capture({ projectId: 'p1', workDir }),
  )
  const dupNamesErr = await catchErr(() =>
    extD1
      .createD1ExternalStateProvider({
        databaseNames: () => ['a', 'a'],
        wranglerPath: fakeWrangler,
      })
      .capture({ projectId: 'p1', workDir }),
  )
  const logged = readFileSync(logFile, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  rmSync(root, { recursive: true, force: true })

  out.extD1 = {
    kind: extD1.KIND,
    emptyCap,
    cap: {
      parts: cap.parts.map((p) => ({
        path: p.path,
        kind: p.kind,
        meta: p.meta,
        text: Buffer.from(p.content).toString('utf8'),
      })),
      records: cap.records,
    },
    exportArgs: logged[0].slice(0, 6),
    executeArgs: logged[1].slice(0, 6),
    zeroErr,
    badNamesErr,
    dupNamesErr,
  }
}

// 3. @molecule/api-project-archive-external-state-duckdb
{
  const root = mkdtempSync(join(tmpdir(), 'mol-ext-duck-'))
  const dbPath = join(root, 'app.duckdb')
  writeFileSync(dbPath, Buffer.from('DUCKDB-MAIN'))
  writeFileSync(`${dbPath}.wal`, Buffer.from('DUCKDB-WAL'))
  const prov = extDuckdb.createDuckdbExternalStateProvider({
    databasePaths: (id) => (id === 'missing' ? [join(root, 'nope.duckdb')] : [dbPath]),
  })
  const cap = await prov.capture({ projectId: 'p1', workDir: root })
  const partDir = join(root, 'parts')
  mkdirSync(partDir)
  const partMap = new Map()
  for (const part of cap.parts) {
    const p = join(partDir, String(partMap.size))
    writeFileSync(p, Buffer.from(part.content))
    partMap.set(part.path, p)
  }
  rmSync(dbPath)
  rmSync(`${dbPath}.wal`)
  await prov.restore({ projectId: 'p1', records: cap.records, partPath: (p) => partMap.get(p) })
  const restoredMain = readFileSync(dbPath, 'utf8')
  const restoredWal = readFileSync(`${dbPath}.wal`, 'utf8')
  const missingErr = await catchErr(() => prov.capture({ projectId: 'missing', workDir: root }))
  rmSync(root, { recursive: true, force: true })

  out.extDuckdb = {
    kind: extDuckdb.KIND,
    partCount: cap.parts.length,
    recordKinds: cap.records.map((r) => r.kind),
    partSuffixes: cap.parts.map((p) => p.path.endsWith('.wal')),
    restoredMain,
    restoredWal,
    missingErrHasRefusal: missingErr.includes('Refusing to treat a missing configured database'),
  }
}

// 4. @molecule/api-project-archive-external-state-motherduck
{
  const prevTok = process.env.MOTHERDUCK_TOKEN
  delete process.env.MOTHERDUCK_TOKEN
  const missingTokenErr = await catchErr(() =>
    extMotherduck
      .createMotherduckExternalStateProvider({ databases: () => ['my_db'] })
      .capture({ projectId: 'p1', workDir: tmpdir() }),
  )
  const emptyCap = await extMotherduck
    .createMotherduckExternalStateProvider({ databases: () => [], token: 'tok' })
    .capture({ projectId: 'p1', workDir: tmpdir() })
  const badNameErr = await catchErr(() =>
    extMotherduck
      .createMotherduckExternalStateProvider({ databases: () => ['bad/name'], token: 'tok' })
      .capture({ projectId: 'p1', workDir: tmpdir() }),
  )
  const dupNameErr = await catchErr(() =>
    extMotherduck
      .createMotherduckExternalStateProvider({ databases: () => ['md:db1', 'db1'], token: 'tok' })
      .capture({ projectId: 'p1', workDir: tmpdir() }),
  )
  const unconfiguredRestoreErr = await catchErr(() =>
    extMotherduck
      .createMotherduckExternalStateProvider({ databases: () => ['db1'], token: 'tok' })
      .restore({
        projectId: 'p1',
        records: [
          { kind: 'motherduck', id: 'other:schema.sql', part: 'p', detail: { database: 'other' } },
        ],
        partPath: () => '/nonexistent',
      }),
  )
  if (prevTok !== undefined) process.env.MOTHERDUCK_TOKEN = prevTok

  out.extMotherduck = {
    kind: extMotherduck.KIND,
    missingTokenErr,
    emptyCap,
    badNameErr,
    dupNameErr,
    unconfiguredRestoreErr,
  }
}

// 5. @molecule/api-project-archive-external-state-mysql
{
  const parsed = extMysql.parseConnection('mysql://alice:s%40cret@db.host:3307/app_db')
  const noDbErr = await catchErr(() => extMysql.parseConnection('mysql://alice@db.host:3306/'))
  const badUrlErr = await catchErr(() => extMysql.parseConnection('not a url'))

  const root = mkdtempSync(join(tmpdir(), 'mol-ext-mysql-'))
  const binDir = join(root, 'bin')
  const workDir = join(root, 'work')
  mkdirSync(binDir)
  mkdirSync(workDir)
  const logFile = join(root, 'mysql.log')
  writeFileSync(
    join(binDir, 'mysqldump'),
    `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ cmd: 'mysqldump', args: process.argv.slice(2), pwd: process.env.MYSQL_PWD }) + '\\n')
process.stdout.write('-- mysql dump\\nSELECT 1;\\n')
`,
  )
  writeFileSync(
    join(binDir, 'mysql'),
    `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs'
const stdin = readFileSync(0, 'utf8')
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ cmd: 'mysql', args: process.argv.slice(2), pwd: process.env.MYSQL_PWD, stdin }) + '\\n')
`,
  )
  chmodSync(join(binDir, 'mysqldump'), 0o755)
  chmodSync(join(binDir, 'mysql'), 0o755)

  const prevPath = process.env.PATH
  process.env.PATH = `${binDir}:${prevPath}`
  let cap
  let logged
  try {
    const prov = extMysql.createMysqlExternalStateProvider({
      databaseUrls: () => ['mysql://alice:pw@127.0.0.1:3307/shop_db'],
    })
    cap = await prov.capture({ projectId: 'p1', workDir })
    const dumpFile = join(root, 'in.sql')
    writeFileSync(dumpFile, Buffer.from(cap.parts[0].content))
    await prov.restore({ projectId: 'p1', records: cap.records, partPath: () => dumpFile })
    logged = readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
  } finally {
    process.env.PATH = prevPath
    rmSync(root, { recursive: true, force: true })
  }

  out.extMysql = {
    kind: extMysql.KIND,
    parsed,
    noDbErr,
    badUrlErr,
    cap: {
      parts: cap.parts.map((p) => ({
        path: p.path,
        kind: p.kind,
        meta: p.meta,
        text: Buffer.from(p.content).toString('utf8'),
      })),
      records: cap.records,
    },
    logged,
  }
}

// 6. @molecule/api-project-archive-external-state-pglite
{
  const root = mkdtempSync(join(tmpdir(), 'mol-ext-pglite-'))
  const memProv = extPglite.createPgliteExternalStateProvider({
    dataDirs: () => ['memory://'],
  })
  const memCap = await memProv.capture({ projectId: 'p1', workDir: root })
  await memProv.restore({ projectId: 'p1', records: memCap.records, partPath: () => '' })

  const schemeErr = await catchErr(() =>
    extPglite
      .createPgliteExternalStateProvider({ dataDirs: () => ['idb://browser-db'] })
      .capture({ projectId: 'p1', workDir: root }),
  )
  const dupErr = await catchErr(() =>
    extPglite
      .createPgliteExternalStateProvider({ dataDirs: () => ['memory://', 'memory://'] })
      .capture({ projectId: 'p1', workDir: root }),
  )
  const badFormatErr = await catchErr(() =>
    extPglite.createPgliteExternalStateProvider({ dataDirs: () => [join(root, 'db')] }).restore({
      projectId: 'p1',
      records: [
        {
          kind: 'pglite',
          id: join(root, 'db'),
          part: 'p',
          detail: { format: 'wrong', sha256: '0'.repeat(64), bytes: 1, tables: '{}' },
        },
      ],
      partPath: () => '',
    }),
  )
  const gz = gzipSync(Buffer.from('hello pglite'))
  const inflated = Buffer.from(await extPglite.inflateDump(new Uint8Array(gz), 100)).toString(
    'utf8',
  )
  const inflateErr = await catchErr(() => extPglite.inflateDump(new Uint8Array(gz), 5))
  const joinedErr = new extPglite.JoinedInstanceError('/data/pg').message
  rmSync(root, { recursive: true, force: true })

  out.extPglite = {
    kind: extPglite.KIND,
    dumpFormat: extPglite.DUMP_FORMAT,
    sha256: extPglite.sha256Hex(new Uint8Array(Buffer.from('abc'))),
    canonicalCounts: extPglite.canonicalCounts({ b: '2', a: '1' }),
    memCap,
    schemeErr,
    dupErr,
    badFormatHasMsg: badFormatErr.includes(
      'in format wrong; this provider reads pglite-datadir-tar-gzip',
    ),
    inflated,
    inflateErr,
    joinedErr,
  }
}

// 7. @molecule/api-project-archive-external-state-postgresql
{
  const parsed = extPg.parseConnection('postgresql://bob:s%40cret@pg.host:5433/prod_db')
  const noDbErr = await catchErr(() => extPg.parseConnection('postgresql://bob@pg.host:5432/'))
  const badUrlErr = await catchErr(() => extPg.parseConnection('not a url'))

  const root = mkdtempSync(join(tmpdir(), 'mol-ext-pg-'))
  const binDir = join(root, 'bin')
  const workDir = join(root, 'work')
  mkdirSync(binDir)
  mkdirSync(workDir)
  const logFile = join(root, 'pg.log')
  writeFileSync(
    join(binDir, 'pg_dump'),
    `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ cmd: 'pg_dump', args: process.argv.slice(2), pgdb: process.env.PGDATABASE, pgpw: process.env.PGPASSWORD }) + '\\n')
process.stdout.write('PGDMP-DATA')
`,
  )
  writeFileSync(
    join(binDir, 'pg_restore'),
    `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs'
const stdin = readFileSync(0, 'utf8')
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ cmd: 'pg_restore', args: process.argv.slice(2), pgdb: process.env.PGDATABASE, pgpw: process.env.PGPASSWORD, stdin }) + '\\n')
`,
  )
  chmodSync(join(binDir, 'pg_dump'), 0o755)
  chmodSync(join(binDir, 'pg_restore'), 0o755)

  const prevPath = process.env.PATH
  process.env.PATH = `${binDir}:${prevPath}`
  let cap
  let logged
  try {
    const prov = extPg.createPostgresqlExternalStateProvider({
      databaseUrls: () => ['postgresql://bob:pw@127.0.0.1:5433/prod_db'],
    })
    cap = await prov.capture({ projectId: 'p1', workDir })
    const dumpFile = join(root, 'in.dump')
    writeFileSync(dumpFile, Buffer.from(cap.parts[0].content))
    await prov.restore({ projectId: 'p1', records: cap.records, partPath: () => dumpFile })
    logged = readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
  } finally {
    process.env.PATH = prevPath
    rmSync(root, { recursive: true, force: true })
  }

  out.extPg = {
    kind: extPg.KIND,
    parsed,
    noDbErr,
    badUrlErr,
    cap: {
      parts: cap.parts.map((p) => ({
        path: p.path,
        kind: p.kind,
        meta: p.meta,
        text: Buffer.from(p.content).toString('utf8'),
      })),
      records: cap.records,
    },
    logged,
  }
}

// 8. @molecule/api-project-archive-external-state-sqlite
{
  const root = mkdtempSync(join(tmpdir(), 'mol-ext-sqlite-'))
  const binDir = join(root, 'bin')
  const workDir = join(root, 'work')
  mkdirSync(binDir)
  mkdirSync(workDir)
  const dbPath = join(root, 'data.sqlite')
  writeFileSync(dbPath, 'SQLITE-FILE')
  const logFile = join(root, 'sqlite.log')
  writeFileSync(
    join(binDir, 'sqlite3'),
    `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs'
const args = process.argv.slice(2)
if (args.includes('.dump')) {
  appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ op: 'dump', args }) + '\\n')
  process.stdout.write('BEGIN TRANSACTION;\\nCOMMIT;\\n')
} else {
  const stdin = readFileSync(0, 'utf8')
  appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ op: 'restore', args, stdin }) + '\\n')
}
`,
  )
  chmodSync(join(binDir, 'sqlite3'), 0o755)

  const prevPath = process.env.PATH
  process.env.PATH = `${binDir}:${prevPath}`
  let cap
  let logged
  let missingErr
  try {
    const prov = extSqlite.createSqliteExternalStateProvider({
      databasePaths: (id) => (id === 'missing' ? [join(root, 'missing.sqlite')] : [dbPath]),
    })
    cap = await prov.capture({ projectId: 'p1', workDir })
    const dumpFile = join(root, 'in.sql')
    writeFileSync(dumpFile, Buffer.from(cap.parts[0].content))
    await prov.restore({ projectId: 'p1', records: cap.records, partPath: () => dumpFile })
    missingErr = await catchErr(() => prov.capture({ projectId: 'missing', workDir }))
    logged = readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
  } finally {
    process.env.PATH = prevPath
    rmSync(root, { recursive: true, force: true })
  }

  out.extSqlite = {
    kind: extSqlite.KIND,
    cap: {
      parts: cap.parts.map((p) => ({
        path: p.path.endsWith('.sql'),
        kind: p.kind,
        engine: p.meta.engine,
        text: Buffer.from(p.content).toString('utf8'),
      })),
      recordKind: cap.records[0].kind,
    },
    dumpArgsTail: logged[0].args[2],
    restoreStdin: logged[1].stdin,
    missingErrHasRefusal: missingErr.includes('Refusing to treat a missing configured database'),
  }
}

console.log(JSON.stringify(out))
