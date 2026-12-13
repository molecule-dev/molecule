import { text as readStdin } from 'node:stream/consumers'
import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'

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
    return err?.message ?? String(err)
  }
}

function out(payload) {
  console.log = origLog
  console.warn = origWarn
  console.error = origError
  process.stdout.write(JSON.stringify(payload))
}

if (input.mode === 'd1') {
  const { createD1ExternalStateProvider, KIND } =
    await import('@molecule/api-project-archive-external-state-d1')
  const root = mkdtempSync(join(tmpdir(), 'ref-d1-'))
  try {
    const logFile = join(root, 'invocations.jsonl')
    const restoredFile = join(root, 'restored.sql')
    const stubPath = join(root, 'fake-wrangler')
    writeFileSync(
      stubPath,
      `#!/usr/bin/env node
const { appendFileSync, readFileSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n');
const cmd = args[1];
const dbName = args[2];
if (dbName === 'mol_fail') process.exit(1);
if (cmd === 'export') {
  const outIdx = args.indexOf('--output');
  const dest = args[outIdx + 1];
  if (dbName === 'mol_empty') {
    writeFileSync(dest, '');
  } else {
    writeFileSync(dest, 'CREATE TABLE t (id INT); INSERT INTO t VALUES (1); -- ' + dbName + '\\n');
  }
} else if (cmd === 'execute') {
  const fileIdx = args.indexOf('--file');
  const src = args[fileIdx + 1];
  writeFileSync(${JSON.stringify(restoredFile)}, readFileSync(src, 'utf8'));
}
`,
      'utf8',
    )
    chmodSync(stubPath, 0o755)

    const workDir = join(root, 'work')
    mkdirSync(workDir, { recursive: true })

    const provider = createD1ExternalStateProvider({
      databaseNames: () => ['mol_a', 'mol_b'],
      wranglerPath: stubPath,
    })
    const cap = await provider.capture({ projectId: 'p1', workDir })

    const localProvider = createD1ExternalStateProvider({
      databaseNames: () => ['mol_local'],
      wranglerPath: stubPath,
      remote: false,
      wranglerArgs: ['--config', 'wrangler.toml'],
    })
    await localProvider.capture({ projectId: 'p1', workDir })

    const emptyCap = await createD1ExternalStateProvider({
      databaseNames: () => [],
      wranglerPath: stubPath,
    }).capture({ projectId: 'p1', workDir })

    // Restore round-trip
    const extractDir = join(root, 'extract')
    mkdirSync(extractDir, { recursive: true })
    for (const part of cap.parts) {
      const dest = join(extractDir, part.path)
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, part.content)
    }
    const singleRestoreProvider = createD1ExternalStateProvider({
      databaseNames: () => ['mol_a'],
      wranglerPath: stubPath,
    })
    await singleRestoreProvider.restore({
      projectId: 'p1',
      records: [cap.records[0]],
      partPath: (p) => join(extractDir, p),
    })
    const restoredSql = readFileSync(restoredFile, 'utf8')

    const errors = {
      emptyName: await captureError(() =>
        createD1ExternalStateProvider({
          databaseNames: () => [''],
          wranglerPath: stubPath,
        }).capture({ projectId: 'p1', workDir }),
      ),
      dashName: await captureError(() =>
        createD1ExternalStateProvider({
          databaseNames: () => ['-bad'],
          wranglerPath: stubPath,
        }).capture({ projectId: 'p1', workDir }),
      ),
      duplicateName: await captureError(() =>
        createD1ExternalStateProvider({
          databaseNames: () => ['dup', 'dup'],
          wranglerPath: stubPath,
        }).capture({ projectId: 'p1', workDir }),
      ),
      zeroByteExport: await captureError(() =>
        createD1ExternalStateProvider({
          databaseNames: () => ['mol_empty'],
          wranglerPath: stubPath,
        }).capture({ projectId: 'p1', workDir }),
      ),
      nonzeroExit: await captureError(() =>
        createD1ExternalStateProvider({
          databaseNames: () => ['mol_fail'],
          wranglerPath: stubPath,
        }).capture({ projectId: 'p1', workDir }),
      ),
      missingBinary: await captureError(() =>
        createD1ExternalStateProvider({
          databaseNames: () => ['mol_a'],
          wranglerPath: join(root, 'no-such-wrangler'),
        }).capture({ projectId: 'p1', workDir }),
      ),
      restoreNoPart: await captureError(() =>
        singleRestoreProvider.restore({
          projectId: 'p1',
          records: [{ kind: KIND, id: 'mol_a' }],
          partPath: (p) => join(extractDir, p),
        }),
      ),
      restoreUnknown: await captureError(() =>
        singleRestoreProvider.restore({
          projectId: 'p1',
          records: [{ kind: KIND, id: 'mol_ghost', part: 'database/d1/mol_ghost.sql' }],
          partPath: (p) => join(extractDir, p),
        }),
      ),
      restoreDuplicate: await captureError(() =>
        singleRestoreProvider.restore({
          projectId: 'p1',
          records: [cap.records[0], cap.records[0]],
          partPath: (p) => join(extractDir, p),
        }),
      ),
      restoreRelativePath: await captureError(() =>
        singleRestoreProvider.restore({
          projectId: 'p1',
          records: [cap.records[0]],
          partPath: () => 'relative/file.sql',
        }),
      ),
    }

    const invocations = readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))

    out({
      root,
      kind: KIND,
      capture: {
        records: cap.records,
        parts: cap.parts.map((p) => ({
          path: p.path,
          kind: p.kind,
          meta: p.meta,
          content: Buffer.from(p.content).toString('utf8'),
        })),
      },
      emptyCap,
      restoredSql,
      invocations,
      errors,
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
} else if (input.mode === 'motherduck') {
  const { createMotherduckExternalStateProvider, KIND } =
    await import('@molecule/api-project-archive-external-state-motherduck')
  const root = mkdtempSync(join(tmpdir(), 'ref-md-es-'))
  const savedTok = process.env.MOTHERDUCK_TOKEN
  const savedCustom = process.env.CUSTOM_MD_TOKEN
  try {
    delete process.env.MOTHERDUCK_TOKEN
    delete process.env.CUSTOM_MD_TOKEN
    const workDir = join(root, 'work')
    mkdirSync(workDir, { recursive: true })
    const schemaFile = join(root, 'schema.sql')
    writeFileSync(schemaFile, 'CREATE TABLE t (a INT);')

    const emptyCap = await createMotherduckExternalStateProvider({
      databases: () => [],
      token: 'tok-valid',
    }).capture({ projectId: 'p1', workDir })

    const errors = {
      missingToken: await captureError(() =>
        createMotherduckExternalStateProvider({ databases: () => ['db'] }).capture({
          projectId: 'p1',
          workDir,
        }),
      ),
      missingCustomToken: await captureError(() =>
        createMotherduckExternalStateProvider({
          databases: () => ['db'],
          tokenEnv: 'CUSTOM_MD_TOKEN',
        }).capture({ projectId: 'p1', workDir }),
      ),
      emptyArrayElem: await captureError(() =>
        createMotherduckExternalStateProvider({ databases: () => [''], token: 'tok' }).capture({
          projectId: 'p1',
          workDir,
        }),
      ),
      invalidSlashName: await captureError(() =>
        createMotherduckExternalStateProvider({
          databases: () => ['bad/name'],
          token: 'tok',
        }).capture({ projectId: 'p1', workDir }),
      ),
      invalidSpaceName: await captureError(() =>
        createMotherduckExternalStateProvider({
          databases: () => [' bad'],
          token: 'tok',
        }).capture({ projectId: 'p1', workDir }),
      ),
      invalidBareMd: await captureError(() =>
        createMotherduckExternalStateProvider({
          databases: () => ['md:'],
          token: 'tok',
        }).capture({ projectId: 'p1', workDir }),
      ),
      duplicateNormalized: await captureError(() =>
        createMotherduckExternalStateProvider({
          databases: () => ['md:app', 'app'],
          token: 'tok',
        }).capture({ projectId: 'p1', workDir }),
      ),
      restoreUnknown: await captureError(() =>
        createMotherduckExternalStateProvider({ databases: () => [], token: 'tok' }).restore({
          projectId: 'p1',
          records: [
            {
              kind: KIND,
              id: 'other:schema.sql',
              part: 'database/motherduck/other/schema.sql',
              detail: { database: 'other' },
            },
          ],
          partPath: () => schemaFile,
        }),
      ),
      restoreNoPart: await captureError(() =>
        createMotherduckExternalStateProvider({ databases: () => ['db'], token: 'tok' }).restore({
          projectId: 'p1',
          records: [{ kind: KIND, id: 'db:schema.sql', detail: { database: 'db' } }],
          partPath: () => schemaFile,
        }),
      ),
      restoreTraversalFile: await captureError(() =>
        createMotherduckExternalStateProvider({ databases: () => ['db'], token: 'tok' }).restore({
          projectId: 'p1',
          records: [
            {
              kind: KIND,
              id: 'db:../escape.sql',
              part: 'database/motherduck/db/schema.sql',
              detail: { database: 'db' },
            },
          ],
          partPath: () => schemaFile,
        }),
      ),
      restoreRelativePartPath: await captureError(() =>
        createMotherduckExternalStateProvider({ databases: () => ['db'], token: 'tok' }).restore({
          projectId: 'p1',
          records: [
            {
              kind: KIND,
              id: 'db:schema.sql',
              part: 'database/motherduck/db/schema.sql',
              detail: { database: 'db' },
            },
          ],
          partPath: () => 'relative/schema.sql',
        }),
      ),
      restoreMissingLoadScript: await captureError(() =>
        createMotherduckExternalStateProvider({ databases: () => ['db'], token: 'tok' }).restore({
          projectId: 'p1',
          records: [
            {
              kind: KIND,
              id: 'db:schema.sql',
              part: 'database/motherduck/db/schema.sql',
              detail: { database: 'db' },
            },
          ],
          partPath: () => schemaFile,
        }),
      ),
      restoreDuplicateFile: await captureError(() =>
        createMotherduckExternalStateProvider({ databases: () => ['db'], token: 'tok' }).restore({
          projectId: 'p1',
          records: [
            {
              kind: KIND,
              id: 'db:schema.sql',
              part: 'database/motherduck/db/schema.sql',
              detail: { database: 'db' },
            },
            {
              kind: KIND,
              id: 'db:schema.sql',
              part: 'database/motherduck/db/schema.sql',
              detail: { database: 'db' },
            },
          ],
          partPath: () => schemaFile,
        }),
      ),
    }

    out({ kind: KIND, emptyCap, errors })
  } finally {
    if (savedTok === undefined) delete process.env.MOTHERDUCK_TOKEN
    else process.env.MOTHERDUCK_TOKEN = savedTok
    if (savedCustom === undefined) delete process.env.CUSTOM_MD_TOKEN
    else process.env.CUSTOM_MD_TOKEN = savedCustom
    rmSync(root, { recursive: true, force: true })
  }
} else if (input.mode === 'pglite') {
  const { createPgliteExternalStateProvider, KIND, DUMP_FORMAT, sha256Hex } =
    await import('@molecule/api-project-archive-external-state-pglite')
  const { createPool } = await import('@molecule/api-database-pglite')
  const root = mkdtempSync(join(tmpdir(), 'ref-pglite-es-'))
  const pools = []
  try {
    const workDir = join(root, 'work')
    const extractDir = join(root, 'extract')
    mkdirSync(workDir, { recursive: true })
    mkdirSync(extractDir, { recursive: true })

    const dataDir = join(root, 'p1', 'pglite')
    const pool = createPool({ dataDir })
    pools.push(pool)
    await pool.exec(`
      CREATE SCHEMA billing;
      CREATE TABLE notes (id serial PRIMARY KEY, body text, data jsonb, blob bytea);
      CREATE TABLE billing.invoices (id int PRIMARY KEY, total numeric(10,2));
      CREATE INDEX notes_body ON notes (body);
    `)
    await pool.query('INSERT INTO notes (body, data, blob) VALUES ($1, $2, $3)', [
      'hello',
      JSON.stringify({ k: 1 }),
      new Uint8Array([1, 2, 3]),
    ])
    await pool.query('INSERT INTO notes (body, data, blob) VALUES ($1, $2, $3)', [
      'world',
      JSON.stringify({ k: 2 }),
      new Uint8Array([4, 5, 6]),
    ])
    await pool.query('INSERT INTO billing.invoices VALUES (1, 12.50), (2, 99.99)')

    const provider = createPgliteExternalStateProvider({ dataDirs: () => [dataDir] })
    const cap = await provider.capture({ projectId: 'p1', workDir })
    const partPath = (p) => join(extractDir, p)
    for (const part of cap.parts) {
      const dest = partPath(part.path)
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, part.content)
    }

    const occupiedErr = await captureError(() =>
      provider.restore({ projectId: 'p1', records: cap.records, partPath }),
    )

    // Destroy and restore into absent folder
    await pool.end()
    pools.pop()
    rmSync(join(root, 'p1'), { recursive: true, force: true })

    await provider.restore({ projectId: 'p1', records: cap.records, partPath })
    const reopened = createPool({ dataDir })
    pools.push(reopened)
    const restoredNotes = (
      await reopened.query(
        "SELECT id, body, data, encode(blob, 'hex') AS blob FROM notes ORDER BY id",
      )
    ).rows
    const restoredInvoices = (
      await reopened.query('SELECT id, total FROM billing.invoices ORDER BY id')
    ).rows
    await reopened.query("INSERT INTO notes (body) VALUES ('after')")
    const nextMaxId = (await reopened.query('SELECT max(id)::int AS m FROM notes')).rows[0].m
    const hasIndex = (
      await reopened.query("SELECT 1 FROM pg_indexes WHERE indexname = 'notes_body'")
    ).rows.length
    await reopened.end()
    pools.pop()
    rmSync(join(root, 'p1'), { recursive: true, force: true })

    // Declared memory:// and empty
    const memProvider = createPgliteExternalStateProvider({ dataDirs: () => ['memory://'] })
    const memCap = await memProvider.capture({ projectId: 'p1', workDir })
    await memProvider.restore({ projectId: 'p1', records: memCap.records, partPath })
    const emptyCap = await createPgliteExternalStateProvider({ dataDirs: () => [] }).capture({
      projectId: 'p1',
      workDir,
    })

    // Tamper & validation errors
    const badPath = partPath(cap.parts[0].path)
    const origBytes = Buffer.from(cap.parts[0].content)
    const corrupted = new Uint8Array(origBytes)
    corrupted[corrupted.length >> 1] ^= 0xff
    writeFileSync(badPath, corrupted)
    const checksumErr = await captureError(() =>
      provider.restore({ projectId: 'p1', records: cap.records, partPath }),
    )

    const truncated = origBytes.subarray(0, 64)
    writeFileSync(badPath, truncated)
    const forgedRecord = {
      ...cap.records[0],
      detail: {
        ...cap.records[0].detail,
        sha256: sha256Hex(truncated),
        bytes: truncated.byteLength,
      },
    }
    const invalidGzipErr = await captureError(() =>
      provider.restore({ projectId: 'p1', records: [forgedRecord], partPath }),
    )

    writeFileSync(badPath, origBytes)
    const tamperedCounts = {
      ...cap.records[0],
      detail: {
        ...cap.records[0].detail,
        tables: JSON.stringify({
          '"billing"."invoices"': '2',
          '"public"."notes"': '99',
          'sequence "public"."notes_id_seq"': '2',
        }),
      },
    }
    const rowCountMismatchErr = await captureError(() =>
      provider.restore({ projectId: 'p1', records: [tamperedCounts], partPath }),
    )
    const folderCleanedAfterMismatch = !existsSync(dataDir)

    const errors = {
      occupiedErr,
      checksumErr,
      invalidGzipErr,
      rowCountMismatchErr,
      emptyElem: await captureError(() =>
        createPgliteExternalStateProvider({ dataDirs: () => [''] }).capture({
          projectId: 'p1',
          workDir,
        }),
      ),
      badScheme: await captureError(() =>
        createPgliteExternalStateProvider({ dataDirs: () => ['idb://app'] }).capture({
          projectId: 'p1',
          workDir,
        }),
      ),
      duplicateDir: await captureError(() =>
        createPgliteExternalStateProvider({ dataDirs: () => ['/a/b', '/a/./b'] }).capture({
          projectId: 'p1',
          workDir,
        }),
      ),
      missingDir: await captureError(() =>
        createPgliteExternalStateProvider({ dataDirs: () => [join(root, 'absent')] }).capture({
          projectId: 'p1',
          workDir,
        }),
      ),
      missingDump: await captureError(() =>
        provider.restore({
          projectId: 'p1',
          records: cap.records,
          partPath: () => join(root, 'does-not-exist.tar.gz'),
        }),
      ),
      undeclaredRestore: await captureError(() =>
        createPgliteExternalStateProvider({ dataDirs: () => [join(root, 'elsewhere')] }).restore({
          projectId: 'p1',
          records: cap.records,
          partPath,
        }),
      ),
      memoryWithPart: await captureError(() =>
        memProvider.restore({
          projectId: 'p1',
          records: [{ kind: KIND, id: 'memory://', part: 'x', detail: { durable: false } }],
          partPath,
        }),
      ),
    }

    out({
      root,
      dumpBytes: cap.parts[0].content.byteLength,
      kind: KIND,
      dumpFormat: DUMP_FORMAT,
      recordMeta: {
        kind: cap.records[0].kind,
        partPrefix: cap.records[0].part.startsWith('database/pglite/'),
        partSuffix: cap.records[0].part.endsWith('.tar.gz'),
        format: cap.records[0].detail.format,
        tables: JSON.parse(String(cap.records[0].detail.tables)),
        shaMatches: cap.records[0].detail.sha256 === sha256Hex(cap.parts[0].content),
        partMetaEngine: cap.parts[0].meta.engine,
        partMetaFormat: cap.parts[0].meta.format,
      },
      restoredNotes,
      restoredInvoices,
      nextMaxId,
      hasIndex,
      memCap,
      emptyCap,
      folderCleanedAfterMismatch,
      errors,
    })
  } finally {
    while (pools.length) await pools.pop().end()
    rmSync(root, { recursive: true, force: true })
  }
} else if (input.mode === 'object-storage') {
  const { createProjectArchiveProvider } =
    await import('@molecule/api-project-archive-object-storage')
  const { ARCHIVE_FORMAT_VERSION } = await import('@molecule/api-project-archive')

  function createMemoryUploads(opts = {}) {
    const store = new Map()
    const deleted = []
    const uploads = {
      store,
      deleted,
      upload(fieldname, stream, info, onError) {
        const id = opts.withoutId ? '' : randomUUID()
        const file = {
          id,
          fieldname,
          filename: info.filename,
          encoding: info.encoding,
          mimetype: info.mimeType,
          size: 0,
          uploaded: false,
        }
        file.uploadPromise = new Promise((resolve, reject) => {
          const chunks = []
          stream.on('data', (c) =>
            chunks.push(typeof c === 'string' ? Buffer.from(c, 'utf8') : Buffer.from(c)),
          )
          stream.on('error', (err) => {
            onError(err)
            reject(err)
          })
          stream.on('end', () => {
            const buf = Buffer.concat(chunks)
            store.set(id, buf)
            file.size = buf.byteLength
            file.uploaded = true
            resolve()
          })
        })
        return file
      },
      async deleteFile(id) {
        deleted.push(id)
        store.delete(id)
      },
      abortUpload() {},
    }
    if (!opts.withoutGetFile) {
      uploads.getFile = async (id) => {
        if (opts.missingOnRead) return null
        const stored = store.get(id)
        if (!stored) return null
        const buf = opts.corruptOnRead ? Buffer.from(opts.corruptOnRead) : stored
        return Readable.from([buf])
      }
    }
    return uploads
  }

  // Cross-runtime check: verify/restore an artifact produced by C#
  if (input.verifyArtifactB64) {
    const uploads = createMemoryUploads()
    const storageId = 'csharp-artifact-id'
    uploads.store.set(storageId, Buffer.from(input.verifyArtifactB64, 'base64'))
    const archiver = createProjectArchiveProvider({ uploads })
    const status = await archiver.status(storageId)
    const restored = await archiver.restore({ projectId: 'dest-proj', storageId })
    out({
      status,
      restored: {
        projectId: restored.projectId,
        manifest: restored.manifest,
        parts: restored.parts.map((p) => ({
          path: p.path,
          mode: p.mode,
          kind: p.kind ?? null,
          meta: p.meta ?? null,
          contentB64: Buffer.from(p.content).toString('base64'),
        })),
      },
    })
  } else {
    const uploads = createMemoryUploads()
    const archiver = createProjectArchiveProvider({ uploads })
    const bytes = (s) => new Uint8Array(Buffer.from(s, 'utf8'))
    const parts = [
      { path: 'source/package.json', content: bytes('{"name":"demo"}'), kind: 'source' },
      {
        path: 'source/src/app/i18n/ja.json',
        content: bytes('{"hi":"こんにちは 🎉"}'),
        kind: 'source',
      },
      {
        path: 'source/bin/tool',
        content: bytes('#!/bin/sh\nexit 0\n'),
        mode: 0o4755,
        kind: 'source',
      },
      { path: 'source/empty.ts', content: new Uint8Array(0), kind: 'source' },
      { path: 'config/.env', content: bytes('FOO=bar\n') },
      { path: 'manifest.json', content: bytes('{"caller":true}') },
      {
        path: 'database/main.dump',
        content: new Uint8Array([0x50, 0x47, 0x44, 0x4d, 0x50, 0x00, 0xff, 0x10]),
        kind: 'database',
        meta: { engine: 'postgresql', format: 'pg_custom', database: 'main' },
      },
      {
        path: 'repos/api.bundle',
        content: new Uint8Array([0x23, 0x20, 0x76, 0x32, 0x0a, 0x01, 0x02]),
        kind: 'repo',
        meta: { remote: 'origin', headSha: 'a'.repeat(40) },
      },
    ]

    const origToIso = Date.prototype.toISOString
    Date.prototype.toISOString = () => '2026-07-25T00:00:00.000Z'
    let archived
    try {
      archived = await archiver.archive({
        projectId: 'proj-sample',
        parts,
        metadata: { tier: 'free', region: 'us-east-1' },
        requiredPaths: ['source/package.json', 'database/main.dump'],
      })
    } finally {
      Date.prototype.toISOString = origToIso
    }

    const artifactBytes = uploads.store.get(archived.storageId)
    const status = await archiver.status(archived.storageId)
    const restored = await archiver.restore({
      projectId: 'proj-dest',
      storageId: archived.storageId,
    })
    const missingStatus = await archiver.status('nonexistent-id')

    // Unverified / orphan cleanup cases
    const corruptUploads = createMemoryUploads({ corruptOnRead: bytes('corrupt-bytes') })
    const corruptRes = await createProjectArchiveProvider({ uploads: corruptUploads }).archive({
      projectId: 'proj-corrupt',
      parts: [{ path: 'a.txt', content: bytes('hi') }],
    })
    const noVerifyRes = await createProjectArchiveProvider({
      uploads: createMemoryUploads(),
      verifyOnArchive: false,
    }).archive({
      projectId: 'proj-noverify',
      parts: [{ path: 'a.txt', content: bytes('hi') }],
    })
    const writeOnlyRes = await createProjectArchiveProvider({
      uploads: createMemoryUploads({ withoutGetFile: true }),
    }).archive({
      projectId: 'proj-writeonly',
      parts: [{ path: 'a.txt', content: bytes('hi') }],
    })
    const allowEmptyRes = await createProjectArchiveProvider({
      uploads: createMemoryUploads(),
      allowEmpty: true,
    }).archive({ projectId: 'proj-empty', parts: [] })

    const errors = {
      emptyDefault: await captureError(() => archiver.archive({ projectId: 'p', parts: [] })),
      minPartsZero: await captureError(() =>
        archiver.archive({
          projectId: 'p',
          parts: [{ path: 'a.txt', content: bytes('x') }],
          minParts: 0,
        }),
      ),
      minPartsFloor: await captureError(() =>
        archiver.archive({
          projectId: 'p',
          parts: [{ path: 'a.txt', content: bytes('x') }],
          minParts: 3,
        }),
      ),
      missingRequired: await captureError(() =>
        archiver.archive({
          projectId: 'p',
          parts: [{ path: 'a.txt', content: bytes('x') }],
          requiredPaths: ['a.txt', 'b.txt'],
        }),
      ),
      absPath: await captureError(() =>
        archiver.archive({ projectId: 'p', parts: [{ path: '/etc/passwd', content: bytes('x') }] }),
      ),
      traversal: await captureError(() =>
        archiver.archive({
          projectId: 'p',
          parts: [{ path: 'src/../../etc/passwd', content: bytes('x') }],
        }),
      ),
      drivePath: await captureError(() =>
        archiver.archive({
          projectId: 'p',
          parts: [{ path: 'C:\\Windows\\x', content: bytes('x') }],
        }),
      ),
      backslash: await captureError(() =>
        archiver.archive({
          projectId: 'p',
          parts: [{ path: 'src\\main.ts', content: bytes('x') }],
        }),
      ),
      paddedSegment: await captureError(() =>
        archiver.archive({
          projectId: 'p',
          parts: [{ path: 'src/ main.ts', content: bytes('x') }],
        }),
      ),
      emptySegment: await captureError(() =>
        archiver.archive({
          projectId: 'p',
          parts: [{ path: 'src//main.ts', content: bytes('x') }],
        }),
      ),
      caseCollision: await captureError(() =>
        archiver.archive({
          projectId: 'p',
          parts: [
            { path: 'App.tsx', content: bytes('1') },
            { path: 'app.tsx', content: bytes('2') },
          ],
        }),
      ),
      nfcCollision: await captureError(() =>
        archiver.archive({
          projectId: 'p',
          parts: [
            { path: 'caf\u00e9.md', content: bytes('1') },
            { path: 'cafe\u0301.md', content: bytes('2') },
          ],
        }),
      ),
      restoreEmptyId: await captureError(() => archiver.restore({ projectId: 'p', storageId: '' })),
      removeEmptyId: await captureError(() => archiver.remove('')),
      restoreMissing: await captureError(() =>
        archiver.restore({ projectId: 'p', storageId: 'missing-id' }),
      ),
    }

    await archiver.remove(archived.storageId)
    const statusAfterRemove = await archiver.status(archived.storageId)

    out({
      formatVersion: ARCHIVE_FORMAT_VERSION,
      artifactB64: artifactBytes.toString('base64'),
      archived: {
        projectId: archived.projectId,
        manifest: archived.manifest,
        bytes: archived.bytes,
        verified: archived.verified,
        verification: archived.verification,
        orphanCleanup: archived.orphanCleanup,
      },
      status,
      missingStatus,
      statusAfterRemove,
      restored: {
        projectId: restored.projectId,
        manifest: restored.manifest,
        parts: restored.parts.map((p) => ({
          path: p.path,
          mode: p.mode,
          kind: p.kind ?? null,
          meta: p.meta ?? null,
          contentB64: Buffer.from(p.content).toString('base64'),
        })),
      },
      corruptRes: {
        verified: corruptRes.verified,
        verification: corruptRes.verification,
        orphanCleanup: corruptRes.orphanCleanup,
        deletedCount: corruptUploads.deleted.length,
      },
      noVerifyRes: {
        verified: noVerifyRes.verified,
        verification: noVerifyRes.verification,
        orphanCleanup: noVerifyRes.orphanCleanup,
      },
      writeOnlyRes: {
        verified: writeOnlyRes.verified,
        verification: writeOnlyRes.verification,
        orphanCleanup: writeOnlyRes.orphanCleanup,
      },
      allowEmptyRes: {
        verified: allowEmptyRes.verified,
        count: allowEmptyRes.manifest.parts.count,
      },
      errors,
    })
  }
} else {
  throw new Error(`Unknown mode: ${String(input.mode)}`)
}
