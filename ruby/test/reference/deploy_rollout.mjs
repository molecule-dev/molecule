import * as rolloutDefault from '@molecule/api-deploy-rollout-default'
import * as rolloutFly from '@molecule/api-deploy-rollout-fly'
import * as rolloutSandbox from '@molecule/api-deploy-rollout-sandbox'
import * as targetS3 from '@molecule/api-deploy-target-s3'

const capture = async (fn) => {
  try {
    return { ok: await fn() }
  } catch (e) {
    return {
      error: e.message,
      code: e.code ?? null,
      role: e.role ?? null,
      failed: e.failed ?? null,
      rolledBack: e.rolledBack ?? null,
      rollbackFailures:
        e.rollbackFailures?.map((f) => ({ id: f.instance.id, step: f.step })) ?? null,
    }
  }
}

// --- 1. deploy-rollout-default ---
const growLog = []
const growEvents = []
let clock = 1000
const growProvider = {
  create: async (i) => {
    const inst = { id: `new-${i}`, upstreamUrl: `http://new-${i}` }
    growEvents.push(['create', inst.id])
    return inst
  },
  waitReady: async (inst) => {
    growEvents.push(['waitReady', inst.id])
    return true
  },
  isServing: async (inst) => {
    growEvents.push(['isServing', inst.id])
    return true
  },
  join: async (inst) => growEvents.push(['join', inst.id]),
  leave: async (inst) => growEvents.push(['leave', inst.id]),
  drain: async (inst, ms) => growEvents.push(['drain', inst.id, ms]),
  destroy: async (inst) => growEvents.push(['destroy', inst.id]),
}
const growOk = await rolloutDefault.runGrowThenShrink({
  provider: growProvider,
  current: [{ id: 'old-1' }, { id: 'old-2' }],
  policy: { replicas: 3, soakMs: 4000, soakProbeMs: 2000, drainMs: 5000 },
  primaryServing: true,
  log: (line) => growLog.push(line),
  now: () => clock,
  sleep: async (ms) => {
    clock += ms
  },
})

const abortEvents = []
const abortRes = await capture(() =>
  rolloutDefault.runGrowThenShrink({
    provider: {
      ...growProvider,
      create: async (i) => {
        const inst = { id: `b-${i}` }
        abortEvents.push(['create', inst.id])
        return inst
      },
      waitReady: async (inst) => inst.id !== 'b-1',
      join: async (inst) => abortEvents.push(['join', inst.id]),
      leave: async (inst) => abortEvents.push(['leave', inst.id]),
      destroy: async (inst) => abortEvents.push(['destroy', inst.id]),
    },
    current: [{ id: 'old-1' }],
    policy: { replicas: 3 },
  }),
)

const inPlaceEvents = []
let ipClock = 0
const inPlaceOk = await rolloutDefault.runInPlace({
  machines: [{ id: 'm1' }, { id: 'm2' }],
  apply: async (m) => inPlaceEvents.push(['apply', m.id]),
  rollback: async (m) => inPlaceEvents.push(['rollback', m.id]),
  probeServing: async () => true,
  policy: { soakMs: 2000, soakProbeMs: 1000 },
  betweenMs: 500,
  now: () => ipClock,
  sleep: async (ms) => {
    ipClock += ms
  },
})

const inPlaceFailEvents = []
const inPlaceFail = await capture(() =>
  rolloutDefault.runInPlace({
    machines: [{ id: 'm1' }, { id: 'm2' }],
    apply: async (m) => {
      inPlaceFailEvents.push(['apply', m.id])
      if (m.id === 'm2') throw new Error('boom')
    },
    rollback: async (m) => inPlaceFailEvents.push(['rollback', m.id]),
    probeServing: async () => true,
  }),
)

const defaultOut = {
  policies: [
    rolloutDefault.resolveRolloutPolicy(undefined, 2),
    rolloutDefault.resolveRolloutPolicy({ maxUnavailable: 1, soakMs: 5000, resume: false }, 3),
  ],
  descriptions: [
    rolloutDefault.describeRolloutResult({ retired: [] }, 1),
    rolloutDefault.describeRolloutResult({ retired: [{ id: 'o1' }] }, 2),
    rolloutDefault.describeRolloutResult({ retired: [{ id: 'o1' }, { id: 'o2' }] }, 3),
  ],
  growOk,
  growEvents,
  growLog,
  abortRes,
  abortEvents,
  inPlaceOk,
  inPlaceEvents,
  inPlaceFail,
  inPlaceFailEvents,
}

// --- 2. deploy-rollout-fly ---
const flyRawJson = JSON.stringify([
  {
    id: '0123456789abcd',
    state: 'started',
    instance_id: 'ver-1',
    config: {
      image: 'registry.fly.io/app:v1',
      services: [{ checks: [{ grace_period: '1m30s' }, { grace_period: '500ms' }] }],
    },
  },
  {
    id: 'fedcba98765432',
    state: 'started',
    version: 'ver-2',
    image_ref: { registry: 'registry.fly.io', repository: 'app', tag: 'v1' },
  },
])
const flyParsed = rolloutFly.parseFlyMachineList(flyRawJson)
const flyHomog = rolloutFly.assertHomogeneousFlyMachines(flyParsed, { appName: 'demo-api' })
const flyMixedErr = await capture(() =>
  rolloutFly.assertHomogeneousFlyMachines([
    flyParsed[0],
    { ...flyParsed[1], imageRef: 'registry.fly.io/app:v2' },
  ]),
)
const flyCalls = []
let listStep = 0
const flyRunner = async (args) => {
  flyCalls.push(args)
  if (args[1] === 'list') {
    listStep += 1
    const state = listStep === 1 ? 'stopped' : 'started'
    return {
      status: 0,
      stdout: JSON.stringify([
        { id: '0123456789abcd', state, instance_id: 'v1', config: { image: 'r/a:1' } },
      ]),
    }
  }
  return { status: 0, stdout: '' }
}
const flyRestarted = await rolloutFly.restartFlyMachine(
  { app: 'demo-api', run: flyRunner, restartBudgetMs: 1000, pollMs: 1 },
  '0123456789abcd',
)

const flyOut = {
  durations: ['500ms', '5s', '1m30s', '1h2m3s', ' 5s', 'bad', null].map(
    rolloutFly.parseFlyDurationMs,
  ),
  parsed: flyParsed,
  homogeneous: flyHomog,
  mixedErr: flyMixedErr,
  badJsonErr: await capture(() => rolloutFly.parseFlyMachineList('{bad')),
  nonArrayErr: await capture(() => rolloutFly.parseFlyMachineList('{}')),
  restarted: flyRestarted,
  flyCalls,
}

// --- 3. deploy-rollout-sandbox ---
const probeUrls = []
globalThis.fetch = async (url) => {
  probeUrls.push(String(url))
  if (String(url).endsWith('/health/ready')) return new Response('missing', { status: 404 })
  return new Response('ok', { status: 200 })
}
const sbReady = await rolloutSandbox.probeSandboxReadiness({
  id: 'sb1',
  upstreamUrl: 'http://sb.local/',
})
const sbExecs = []
const sbDestroyed = []
const sbProvider = rolloutSandbox.createSandboxInstanceProvider({
  provider: { name: 'docker', destroy: async (id) => sbDestroyed.push(id) },
  launch: async (idx) => ({
    sandbox: {
      id: `sb-${idx}`,
      exec: async (cmd, opts) => {
        sbExecs.push({ cmd, opts })
        return { exitCode: 0, stdout: '', stderr: '' }
      },
    },
    upstreamUrl: `http://sb-${idx}.local`,
  }),
  readinessProbe: async () => true,
  readinessPollMs: 1,
})
const sbInst = await sbProvider.create(0)
const sbWaited = await sbProvider.waitReady(sbInst, 50)
await sbProvider.drain(sbInst, 3500)
await sbProvider.destroy(sbInst)

const sandboxOut = {
  sigterm: rolloutSandbox.sigtermNodeProcessesCommand(3500),
  probeReady: sbReady,
  probeUrls,
  name: sbProvider.name,
  createdId: sbInst.id,
  createdUrl: sbInst.upstreamUrl,
  waited: sbWaited,
  execs: sbExecs,
  destroyed: sbDestroyed,
}

// --- 4. deploy-target-s3 ---
const s3Store = new Map()
const s3Client = {
  send: async (cmd) => {
    const type = cmd.constructor.name
    const inp = cmd.input
    if (type === 'HeadObjectCommand') {
      if (s3Store.has(inp.Key)) return {}
      throw Object.assign(new Error('NotFound'), { $metadata: { httpStatusCode: 404 } })
    }
    if (type === 'PutObjectCommand') {
      if (inp.IfNoneMatch === '*' && s3Store.has(inp.Key)) {
        throw Object.assign(new Error('PreconditionFailed'), { $metadata: { httpStatusCode: 412 } })
      }
      s3Store.set(inp.Key, {
        body: typeof inp.Body === 'string' ? inp.Body : Buffer.from(inp.Body).toString('utf8'),
        contentType: inp.ContentType,
        cacheControl: inp.CacheControl,
      })
      return {}
    }
    if (type === 'ListObjectsV2Command') {
      const Contents = [...s3Store.keys()]
        .filter((k) => k.startsWith(inp.Prefix))
        .sort()
        .map((Key) => ({ Key }))
      return { Contents, IsTruncated: false }
    }
    if (type === 'DeleteObjectsCommand') {
      for (const obj of inp.Delete.Objects) s3Store.delete(obj.Key)
      return { Errors: [] }
    }
    throw new Error(`Unexpected command ${type}`)
  },
}

const s3Target = targetS3.createS3DeployTarget({
  bucket: 'my-sites',
  publicBaseUrl: 'https://cdn.example.com/',
  keyPrefix: '/static/',
  client: s3Client,
})
const rel1 = await s3Target.deploy({
  siteId: 'site_1',
  releaseId: 'rel_1',
  files: [
    { path: '/index.html', body: Buffer.from('<h1>hi</h1>') },
    { path: '/assets/app.js', body: Buffer.from('console.log(1)') },
  ],
  routing: { basePath: '/blog/', unmatchedPaths: 'serve-index' },
})
const manifest1 = JSON.parse(s3Store.get('static/site_1/rel_1/manifest.json').body)
delete manifest1.publishedAt
const dupRelErr = await capture(() =>
  s3Target.deploy({
    siteId: 'site_1',
    releaseId: 'rel_1',
    files: [{ path: '/index.html', body: Buffer.from('x') }],
    routing: { basePath: null, unmatchedPaths: 'not-found' },
  }),
)
await s3Target.deploy({
  siteId: 'site_1',
  releaseId: 'rel_2',
  files: [{ path: '/index.html', body: Buffer.from('<h1>v2</h1>') }],
  routing: { basePath: null, unmatchedPaths: 'not-found' },
})
await s3Target.remove('site_1', { keepReleaseIds: ['rel_2'] })
const keysAfterKeep = [...s3Store.keys()].sort()
await s3Target.remove('site_1')
const keysAfterRemove = [...s3Store.keys()].sort()

const s3Out = {
  contentTypes: [
    targetS3.contentTypeFor('/index.html'),
    targetS3.contentTypeFor('/a/app.mjs'),
    targetS3.contentTypeFor('/font.woff2'),
    targetS3.contentTypeFor('/Makefile'),
    targetS3.contentTypeFor('/x.bin', ' application/custom '),
  ],
  invalidPaths: ['no-slash', '/dir/', '/a\\b', '/a//b', '/a/../b', '/ok.html'].map(
    targetS3.invalidSitePath,
  ),
  release1: rel1,
  manifest1,
  dupRelErr,
  keysAfterKeep,
  keysAfterRemove,
  noIndexErr: await capture(() =>
    s3Target.deploy({
      siteId: 'site_1',
      releaseId: 'rel_3',
      files: [{ path: '/other.html', body: Buffer.from('x') }],
      routing: { basePath: null, unmatchedPaths: 'not-found' },
    }),
  ),
}

console.log(
  JSON.stringify({
    flyRawJson,
    default: defaultOut,
    fly: flyOut,
    sandbox: sandboxOut,
    s3: s3Out,
  }),
)
