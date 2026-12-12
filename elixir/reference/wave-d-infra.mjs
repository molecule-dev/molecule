import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import * as csDocker from '@molecule/api-code-sandbox-docker'
import * as csE2b from '@molecule/api-code-sandbox-e2b'
import * as csFlyio from '@molecule/api-code-sandbox-flyio'
import * as csSprites from '@molecule/api-code-sandbox-flyio-sprites'
import * as mhCloudRun from '@molecule/api-model-hosting-cloud-run'
import * as mhDocker from '@molecule/api-model-hosting-docker'
import * as mhKoyeb from '@molecule/api-model-hosting-koyeb'
import * as mhModal from '@molecule/api-model-hosting-modal'
import * as mhRunpod from '@molecule/api-model-hosting-runpod'
import * as drDefault from '@molecule/api-deploy-rollout-default'
import * as drFly from '@molecule/api-deploy-rollout-fly'
import * as drSandbox from '@molecule/api-deploy-rollout-sandbox'
import * as dtS3 from '@molecule/api-deploy-target-s3'
import * as stgCompose from '@molecule/api-staging-docker-compose'
import * as testingPkg from '@molecule/api-testing'
import * as mockSrv from '@molecule/api-mock-server'
import * as dbD1 from '@molecule/api-database-d1'
import * as dbDuckdb from '@molecule/api-database-duckdb'
import * as dbMotherduck from '@molecule/api-database-motherduck'
import * as dbPglite from '@molecule/api-database-pglite'
import * as paObj from '@molecule/api-project-archive-object-storage'
import * as paD1 from '@molecule/api-project-archive-external-state-d1'
import * as paDuckdb from '@molecule/api-project-archive-external-state-duckdb'
import * as paMotherduck from '@molecule/api-project-archive-external-state-motherduck'
import * as paMysql from '@molecule/api-project-archive-external-state-mysql'
import * as paPg from '@molecule/api-project-archive-external-state-postgresql'
import * as paSqlite from '@molecule/api-project-archive-external-state-sqlite'
import * as paPglite from '@molecule/api-project-archive-external-state-pglite'
import * as qRedis from '@molecule/api-queue-redis'
import * as qSqs from '@molecule/api-queue-sqs'
import * as cronBullmq from '@molecule/api-cron-bullmq'
import * as cronNode from '@molecule/api-cron-node-cron'
import * as schedCf from '@molecule/api-scheduler-cloudflare'
import * as schedDef from '@molecule/api-scheduler-default'
import * as schedPg from '@molecule/api-scheduler-postgresql'
import * as rtSio from '@molecule/api-realtime-socketio'
import * as rtSse from '@molecule/api-realtime-sse'
import * as rtYjs from '@molecule/api-realtime-yjs'
import * as sEs from '@molecule/api-search-elasticsearch'
import * as sPg from '@molecule/api-search-postgres'
import * as sSqlite from '@molecule/api-search-sqlite'
import * as compGdpr from '@molecule/api-compliance-gdpr'
import * as contentMd from '@molecule/api-content-markdown'
import * as mtSchema from '@molecule/api-multi-tenancy-schema'
import * as paraFile from '@molecule/api-paracrine-file'
import * as permCasbin from '@molecule/api-permissions-casbin'
import * as repDb from '@molecule/api-reporting-database'
import * as wfDb from '@molecule/api-workflow-database'

console.log = () => {}
console.warn = () => {}

async function catchMsg(fn) {
  try {
    await fn()
    return null
  } catch (e) {
    return e instanceof Error ? e.message : String(e)
  }
}

const out = {}

// 1-4. Code Sandboxes
{
  const dp = csDocker.createProvider({})
  const e2bp = csE2b.createProvider({ apiKey: 'test-e2b-key' })
  const flyp = csFlyio.createProvider({ apiToken: 'test-fly-token' })
  const sp = csSprites.createProvider({ token: 'test-sprite-token' })
  out.sandboxes = {
    docker: { name: dp.name, caps: dp.hostingCapabilities },
    e2b: { name: e2bp.name, caps: e2bp.hostingCapabilities },
    flyio: {
      name: flyp.name,
      caps: flyp.hostingCapabilities,
      appName: csFlyio.appNameForProject('mol-sandbox', 'My_App 42!'),
      badIdErr: await catchMsg(() => csFlyio.parseSandboxId('no-colon')),
    },
    sprites: {
      name: sp.name,
      spriteName: csSprites.spriteNameFor('mol-', 'My App!'),
      statuses: [
        csSprites.mapSpriteStatus('running'),
        csSprites.mapSpriteStatus('warm'),
        csSprites.mapSpriteStatus('cold'),
        csSprites.mapSpriteStatus('other'),
      ],
    },
  }
}

// 5-9. Model Hosting
{
  const cr = mhCloudRun.createProvider({ projectId: 'demo-proj', serviceAccountJson: '{}' })
  const dk = mhDocker.createProvider({})
  const ky = mhKoyeb.createProvider({ apiToken: 'test-koyeb-tok' })
  const md = mhModal.createProvider({ workspace: 'demo-ws' })
  const rp = mhRunpod.createProvider({ apiKey: 'test-runpod-key' })
  out.modelHosting = {
    cloudRun: { name: cr.name, caps: cr.capabilities },
    docker: { name: dk.name, caps: dk.capabilities },
    koyeb: { name: ky.name, caps: ky.capabilities },
    modal: {
      name: md.name,
      caps: md.capabilities,
      est: await md.estimate(
        {
          name: 'demo-llm',
          image: 'vllm/vllm:latest',
          port: 8000,
          healthPath: '/health',
          region: 'us',
          accelerator: { kind: 'gpu', model: 'L4', minVramGb: 24 },
          scaling: { minInstances: 1, maxInstances: 2, idleTimeoutSeconds: 60 },
          access: 'public',
          command: ['vllm', 'serve'],
        },
        { requestsPerDay: 100, busyMsPerRequest: 500 },
      ),
    },
    runpod: { name: rp.name, caps: rp.capabilities },
  }
}

// 10-16. Deploy Rollout, Deploy Target, Staging, Testing, Mock Server
{
  const pol = drDefault.resolveRolloutPolicy({ replicas: 3, maxUnavailable: 1 }, 3)
  const desc = drDefault.describeRolloutResult({ retired: [{ id: 'old1' }] }, 2)
  const flyDur = drFly.parseFlyDurationMs('1m30s')
  const flyMachines = drFly.parseFlyMachineList(
    JSON.stringify([
      {
        id: '0123456789abcd',
        state: 'started',
        instance_id: 'v1',
        config: { image: 'reg/app:1', services: [{ checks: [{ grace_period: '15s' }] }] },
      },
    ]),
  )
  const homo = drFly.assertHomogeneousFlyMachines(flyMachines, 'my-app')
  const sigCmd = drSandbox.sigtermNodeProcessesCommand(5000)
  const s3Mime = [
    dtS3.contentTypeFor('/index.html'),
    dtS3.contentTypeFor('/app.wasm'),
    dtS3.contentTypeFor('/data.unknown'),
  ]
  const s3Invalid = [
    Boolean(dtS3.invalidSitePath('no-slash')),
    Boolean(dtS3.invalidSitePath('/a/../b')),
    dtS3.invalidSitePath('/ok.js'),
  ]
  const stgArt = stgCompose.generateApiDeploymentArtifacts({ port: 4000 })
  const userFix = testingPkg.createUserFixture({ name: 'Ada' })
  const mockSeed = mockSrv.seedFromPath('blog', '/api/posts')
  const mockApiPath = mockSrv.toApiPath('/posts')
  const mockState = [mockSrv.parseState('empty'), mockSrv.parseState('bogus')]
  out.deployStagingTesting = {
    drDefault: { name: drDefault.provider.name, pol, desc },
    drFly: { flyDur, flyMachines, homo },
    drSandbox: { hasKillTerm: sigCmd.includes('kill -TERM') },
    dtS3: { s3Mime, s3Invalid },
    stgCompose: {
      name: stgCompose.provider.name,
      hasDockerfile: Boolean(stgArt.Dockerfile),
      port: stgCompose.fallbackPort ? stgCompose.fallbackPort(4001, 'feat-a') : null,
      nginxHasSpa: stgCompose.generateNginxConf().includes('try_files'),
    },
    testing: { hasUserEmail: Boolean(userFix.email), userName: userFix.name },
    mockServer: { mockSeed, mockApiPath, mockState },
  }
}

// 17-20. Database Engines (D1, DuckDB, MotherDuck, PGlite)
{
  const supportOf = (caps) =>
    Object.fromEntries(Object.entries(caps).map(([k, v]) => [k, v.support]))
  const d1MissingErr = await catchMsg(() => dbD1.createPool({}))
  const duckCaps = supportOf(dbDuckdb.sqlCapabilities)
  const duckDdl = dbDuckdb.translateDdlToDuckdb
    ? dbDuckdb.translateDdlToDuckdb(
        'CREATE UNIQUE INDEX idx_u ON "t" ("email") WHERE "deleted" IS NULL;',
      )
    : null
  const mdMissingErr = await catchMsg(() => {
    const prev = process.env.MOTHERDUCK_TOKEN
    delete process.env.MOTHERDUCK_TOKEN
    try {
      return dbMotherduck.createPool({})
    } finally {
      if (prev !== undefined) process.env.MOTHERDUCK_TOKEN = prev
    }
  })
  out.dbEngines = {
    d1: { missingErr: Boolean(d1MissingErr), caps: supportOf(dbD1.sqlCapabilities) },
    duckdb: { caps: duckCaps, duckDdl },
    motherduck: {
      missingErr: Boolean(mdMissingErr),
      caps: supportOf(dbMotherduck.sqlCapabilities),
    },
    pglite: { caps: supportOf(dbPglite.sqlCapabilities) },
  }
}

// 21-28. Project Archive + 7 External State bonds
{
  const memFiles = new Map()
  let seq = 0
  const fakeUploads = {
    upload: (_f, stream) => {
      const id = `obj-${++seq}`
      const uploadPromise = (async () => {
        const chunks = []
        for await (const c of stream) chunks.push(Buffer.from(c))
        memFiles.set(id, Buffer.concat(chunks))
      })()
      return { id, url: `mem://${id}`, uploadPromise }
    },
    getFile: async (id) => {
      const buf = memFiles.get(id)
      return buf ? Readable.from([buf]) : null
    },
    deleteFile: async (id) => {
      memFiles.delete(id)
    },
  }
  const arch = paObj.createProjectArchiveProvider({ uploads: fakeUploads, verifyOnArchive: true })
  const archived = await arch.archive({
    projectId: 'proj-1',
    createdAt: '2026-04-01T00:00:00.000Z',
    parts: [
      {
        path: 'src/index.ts',
        content: Buffer.from('export const x = 1\n'),
        mode: 0o644,
        kind: 'code',
      },
    ],
  })
  const restored = await arch.restore({ projectId: 'proj-1', storageId: archived.storageId })
  const mysqlConn = paMysql.parseConnection('mysql://root:pw@db.local:3306/appdb')
  const pgConn = paPg.parseConnection('postgresql://pguser:pw@db.local:5432/appdb')
  out.archives = {
    obj: {
      createdAt: archived.manifest.createdAt,
      sha256: archived.manifest.parts.sha256,
      count: archived.manifest.parts.count,
      bytes: archived.manifest.parts.bytes,
      formatVersion: archived.manifest.formatVersion,
      restoredContent: Buffer.from(restored.parts[0].content).toString('utf8'),
    },
    d1Kind: paD1.KIND,
    duckdbKind: paDuckdb.KIND,
    motherduckKind: paMotherduck.KIND,
    mysql: {
      kind: paMysql.KIND,
      database: mysqlConn.database,
      hasPwdEnv: Boolean(mysqlConn.env?.MYSQL_PWD),
    },
    pg: { kind: paPg.KIND, database: pgConn.database, pgHost: pgConn.env?.PGHOST },
    sqliteKind: paSqlite.KIND,
    pglite: { kind: paPglite.KIND, dumpFormat: paPglite.DUMP_FORMAT },
  }
}

// 29-35. Queues, Cron, Scheduler
{
  const badCronUrl = await catchMsg(() =>
    cronBullmq.createProvider({ connection: { url: 'http://bad' } }),
  )
  const nc = cronNode.createProvider()
  const badCronExpr = await catchMsg(() => nc.schedule('bad', 'not-a-cron', () => {}))
  let ncRuns = 0
  const ncId = await nc.schedule(
    'demo',
    '0 * * * *',
    () => {
      ncRuns++
    },
    { maxRuns: 1 },
  )
  await nc.runNow(ncId)
  const ncLimitErr = await catchMsg(() => nc.runNow(ncId))
  await nc.close()

  const cf = schedCf.createProvider()
  let cfRuns = 0
  cf.schedule({
    name: 't1',
    intervalMs: 1000,
    handler: () => {
      cfRuns++
    },
  })
  cf.start()
  const cfStatuses = await cf.runDueTasks()

  const sd = schedDef.createProvider({ staggerMs: 0 })
  const badInterval = await catchMsg(() =>
    sd.schedule({ name: 'bad', intervalMs: 0, handler: () => {} }),
  )
  sd.stop()

  const pgKey = schedPg.advisoryKeyForTask ? schedPg.advisoryKeyForTask('nightly-rollup') : null
  out.queuesCronSched = {
    qRedisHasCreate: typeof qRedis.createProvider === 'function',
    qSqsHasCreate: typeof qSqs.createProvider === 'function',
    cronBullmqBadUrl: badCronUrl,
    cronNode: { badCronExpr, ncRuns, ncLimitErr },
    schedCf: { cfRuns, totalRuns: cfStatuses[0]?.totalRuns, nextRunAt: cfStatuses[0]?.nextRunAt },
    schedDef: { badInterval },
    schedPg: { pgKey },
  }
}

// 36-48. Realtime, Search, Compliance, Content, Multi-Tenancy, Paracrine, Casbin, Reporting, Workflow
{
  const yjsP = rtYjs.createProvider()
  const yRoom = await yjsP.createRoom('doc-1')
  await yjsP.joinRoom(yRoom.id, 'c1')
  const yBadData = await catchMsg(() => yjsP.broadcast(yRoom.id, 'yjs:update', 'not-bytes'))
  const yPend = yjsP.pending().length
  await yjsP.close()

  const esP = sEs.createProvider({ node: 'http://127.0.0.1:1' })
  const esTextFilterErr = await catchMsg(() =>
    esP.createIndex('items', { fields: { title: { type: 'text' } }, filterableFields: ['title'] }),
  )

  const gdprP = compGdpr.createProvider({
    dataCollectors: [
      { category: 'profile', collect: async (u) => ({ id: u }), delete: async () => {} },
    ],
  })
  await gdprP.setConsent('u1', { purpose: 'marketing', granted: true })
  const exp = await gdprP.exportUserData('u1')
  const del = await gdprP.deleteUserData('u1', { categories: ['profile', 'billing'] })

  const mdP = contentMd.createProvider()
  const parsedMd = mdP.parse({
    path: 'posts/hello.md',
    source: '---\nslug: hello-world\ntitle: Hello\ndraft: false\n---\n\nBody text',
  })

  const mtP = mtSchema.createProvider()
  const outsideErr = await catchMsg(() => mtP.setTenant('t1'))
  const insideVal = mtSchema.runWithTenant('t-alpha', () => mtP.getTenant())

  const tmpPara = fs.mkdtempSync(path.join(os.tmpdir(), 'mol-para-ref-'))
  let paraResult = null
  try {
    const pp = paraFile.createProvider({ rootDir: tmpPara })
    const sent = await pp.send({ from: 'agent-a', to: 'agent-b', subject: 'hi', body: 'hello' })
    const pend = await pp.pending('agent-b')
    const recv = await pp.receive({ for: 'agent-b', unreadOnly: true })
    await pp.ack(sent.id, 'agent-b')
    const recvAfter = await pp.receive({ for: 'agent-b', unreadOnly: true })
    await pp.close()
    paraResult = { pendingCount: pend.length, recvBefore: recv.length, recvAfter: recvAfter.length }
  } finally {
    fs.rmSync(tmpPara, { recursive: true, force: true })
  }

  const casP = permCasbin.createProvider()
  await casP.createRole({ name: 'editor', permissions: [{ action: 'write', resource: 'post' }] })
  await casP.assign('alice', 'editor')
  const casCan = [
    await casP.can('alice', 'write', 'post'),
    await casP.can('alice', 'delete', 'post'),
  ]
  const casAbacErr = await catchMsg(() =>
    casP.addPermission('editor', { action: 'edit', resource: 'post', conditions: { owner: true } }),
  )
  const casScopeErr = await catchMsg(() => casP.assign('alice', 'editor', 'org:1'))

  out.realtimeSearchCore = {
    rtSioHasCreate: typeof rtSio.createProvider === 'function',
    rtSseHasCreate: typeof rtSse.createProvider === 'function',
    rtYjs: { yBadData, yPend },
    sEs: { esTextFilterErr },
    sPgHasCreate: typeof sPg.createProvider === 'function',
    sSqliteHasCreate: typeof sSqlite.createProvider === 'function',
    gdpr: {
      hasProfile: Boolean(exp.data.profile),
      delStatus: del.status,
      delCats: del.deletedCategories,
      retCats: del.retainedCategories,
    },
    contentMd: { slug: parsedMd.slug, title: parsedMd.title, body: parsedMd.body },
    mtSchema: { outsideErr: Boolean(outsideErr), insideVal },
    paracrine: paraResult,
    casbin: { casCan, casAbacErr, casScopeErr },
    reportingHasCreate: typeof repDb.createProvider === 'function',
    workflowHasCreate: typeof wfDb.createProvider === 'function',
  }
}

process.stdout.write(JSON.stringify(out))
