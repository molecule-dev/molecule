import { text as readStdin } from 'node:stream/consumers'
import http from 'node:http'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const input = JSON.parse((await readStdin(process.stdin)) || '{}')

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const result = await handler(req)
      res.writeHead(result.status ?? 200, {
        'Content-Type': 'application/json',
        ...(result.headers ?? {}),
      })
      res.end(result.body ?? '')
    })
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => {
          server.closeAllConnections?.()
          return new Promise((r) => server.close(r))
        },
      })
    })
  })
}

async function capture(fn) {
  try {
    return { ok: true, value: await fn() }
  } catch (err) {
    return {
      ok: false,
      name: err?.name ?? null,
      message: err?.message ?? String(err),
      code: err?.code ?? null,
      errorKey: err?.errorKey ?? null,
      role: err?.role ?? null,
      failed: err?.failed ?? null,
      rolledBack: err?.rolledBack ?? null,
      rollbackFailureCount: Array.isArray(err?.rollbackFailures)
        ? err.rollbackFailures.length
        : null,
      outcomeStatus: err?.outcome?.status ?? null,
    }
  }
}

if (input.mode === 'rollout-default') {
  const mod = await import('@molecule/api-deploy-rollout-default')

  const policies = {
    defaults: mod.resolveRolloutPolicy(undefined, 3),
    maxUnavail: mod.resolveRolloutPolicy({ maxUnavailable: 1, soakMs: 3000 }, 4),
    explicit: mod.resolveRolloutPolicy(
      { replicas: 2, minHealthy: 2, drainMs: 5000, rollback: 'none', resume: false },
      3,
    ),
  }

  const descriptions = {
    one: mod.describeRolloutResult({ retired: [] }, 1),
    twoOne: mod.describeRolloutResult({ retired: [{ id: 'a' }] }, 2),
    threeTwo: mod.describeRolloutResult({ retired: [{ id: 'a' }, { id: 'b' }] }, 3),
  }

  // Grow-then-shrink happy path with soak + retirement failure tolerance
  let clock = 1000
  const events = []
  let probeCalls = 0
  const gtsHappy = await mod.runGrowThenShrink({
    current: [{ id: 'old-1' }, { id: 'old-2' }],
    primaryServing: true,
    policy: {
      replicas: 3,
      minHealthy: 2,
      soakMs: 2000,
      soakProbeMs: 1000,
      soakGraceMs: 10000,
      drainMs: 500,
    },
    now: () => clock,
    sleep: async (ms) => {
      clock += ms
    },
    log: (line) => {
      events.push(`log:${line}`)
    },
    provider: {
      name: 'fake',
      async create(i) {
        events.push(`create:${i}`)
        return { id: `new-${i + 1}` }
      },
      async waitReady(inst) {
        events.push(`ready:${inst.id}`)
        return true
      },
      async join(inst) {
        events.push(`join:${inst.id}`)
      },
      async isServing(inst) {
        probeCalls++
        // Flap once on first instance to verify soak restart
        if (inst.id === 'new-1' && probeCalls === 2) return false
        return true
      },
      async leave(inst) {
        events.push(`leave:${inst.id}`)
      },
      async drain(inst, ms) {
        events.push(`drain:${inst.id}:${ms}`)
        if (inst.id === 'old-1') throw new Error('drain timeout')
      },
      async destroy(inst) {
        events.push(`destroy:${inst.id}`)
      },
    },
  })

  // Idempotent resume
  const gtsResume = await mod.runGrowThenShrink({
    current: [{ id: 'old-1' }],
    policy: { replicas: 2, resume: true },
    provider: {
      name: 'fake',
      async list() {
        return [{ id: 'cur-1' }, { id: 'cur-2' }]
      },
      async isServing() {
        return true
      },
      async create() {
        throw new Error('should not create')
      },
      async waitReady() {
        return true
      },
      async join() {},
      async leave() {},
      async drain() {},
      async destroy() {},
    },
  })

  // Grow-then-shrink abort + reverse rollback (including possiblyJoined leave)
  const abortEvents = []
  const gtsAbort = await capture(() =>
    mod.runGrowThenShrink({
      current: [{ id: 'old-1' }],
      policy: { replicas: 3 },
      provider: {
        name: 'fake',
        async create(i) {
          abortEvents.push(`create:${i}`)
          return { id: `new-${i + 1}` }
        },
        async waitReady(inst) {
          abortEvents.push(`ready:${inst.id}`)
          return inst.id === 'new-1'
        },
        async join(inst) {
          abortEvents.push(`join:${inst.id}`)
        },
        async leave(inst) {
          abortEvents.push(`leave:${inst.id}`)
        },
        async drain() {},
        async destroy(inst) {
          abortEvents.push(`destroy:${inst.id}`)
        },
      },
    }),
  )

  // Grow-then-shrink capacity floor refusal
  const gtsCapRefusal = await capture(() =>
    mod.runGrowThenShrink({
      current: [{ id: 'old-1' }],
      primaryServing: false,
      policy: { replicas: 2, minHealthy: 2 },
      provider: {
        name: 'fake',
        async create(i) {
          return { id: `c-${i}` }
        },
        async waitReady() {
          return true
        },
        async join() {},
        async leave() {},
        async drain() {},
        async destroy() {},
      },
    }),
  )

  // In-place happy path + failure reverse rollback + capacity refusal
  const ipApplied = await mod.runInPlace({
    machines: [{ id: 'm1' }, { id: 'm2' }],
    probeServing: async () => true,
    apply: async () => {},
    rollback: async () => {},
  })

  const ipRollbackOrder = []
  const ipAbort = await capture(() =>
    mod.runInPlace({
      machines: [{ id: 'm1' }, { id: 'm2' }],
      probeServing: async () => true,
      apply: async (m) => {
        if (m.id === 'm2') throw new Error('boom')
      },
      rollback: async (m) => {
        ipRollbackOrder.push(m.id)
      },
    }),
  )

  const ipCapRefusal = await capture(() =>
    mod.runInPlace({
      machines: [{ id: 'm1' }, { id: 'm2' }],
      probeServing: async () => false,
      apply: async () => {},
      rollback: async () => {},
    }),
  )

  const ipMissing = await capture(() => mod.runInPlace({ machines: [] }))
  const ipDup = await capture(() =>
    mod.runInPlace({
      machines: [{ id: 'm1' }, { id: 'm1' }],
      probeServing: async () => true,
      apply: async () => {},
      rollback: async () => {},
    }),
  )

  console.log(
    JSON.stringify({
      constants: {
        drain: mod.DEFAULT_ROLLOUT_DRAIN_MS,
        readiness: mod.DEFAULT_ROLLOUT_READINESS_TIMEOUT_MS,
        soakProbe: mod.DEFAULT_SOAK_PROBE_MS,
        minHealthy: mod.DEFAULT_MIN_HEALTHY,
        providerName: mod.provider.name,
      },
      policies,
      descriptions,
      gtsHappy: {
        status: gtsHappy.status,
        created: gtsHappy.created.map((x) => x.id),
        upstreams: gtsHappy.upstreams.map((x) => x.id),
        retired: gtsHappy.retired.map((x) => x.id),
        failureSteps: gtsHappy.failures.map((f) => `${f.instance.id}:${f.step}:${f.error.message}`),
        events,
      },
      gtsResume: {
        status: gtsResume.status,
        upstreams: gtsResume.upstreams.map((x) => x.id),
      },
      gtsAbort,
      abortEvents,
      gtsCapRefusal,
      ipApplied: { applied: ipApplied.applied, ids: ipApplied.instances.map((x) => x.id) },
      ipAbort,
      ipRollbackOrder,
      ipCapRefusal,
      ipMissing,
      ipDup,
    }),
  )
} else if (input.mode === 'rollout-fly') {
  const mod = await import('@molecule/api-deploy-rollout-fly')

  const durations = {
    empty: mod.parseFlyDurationMs(''),
    spaced: mod.parseFlyDurationMs(' 5s'),
    ms: mod.parseFlyDurationMs('500ms'),
    combo: mod.parseFlyDurationMs('1h2m3s4ms'),
    bad: mod.parseFlyDurationMs('5d'),
  }

  const rawList = JSON.stringify([
    {
      id: '0123456789abcd',
      state: 'started',
      instance_id: 'ver-1',
      config: {
        image: 'registry.fly.io/app:v1',
        services: [{ checks: [{ grace_period: '10s' }, { grace_period: '1m5s' }] }],
      },
    },
    {
      id: 'fedcba98765432',
      state: 'started',
      version: 'ver-2',
      image_ref: { registry: 'registry.fly.io', repository: 'app', tag: 'v1' },
      config: { services: [{ checks: [{ grace_period: '500ms' }] }] },
    },
  ])

  const parsed = mod.parseFlyMachineList(rawList)
  const digestList = mod.parseFlyMachineList(
    JSON.stringify([
      {
        id: '0123456789abcd',
        state: 'started',
        instance_id: 'v1',
        image_ref: { registry: 'r.io', repository: 'a', digest: 'sha256:abc' },
      },
    ]),
  )
  const homoOk = mod.assertHomogeneousFlyMachines(parsed, { appName: 'demo-app' })
  const homoEmpty = await capture(() =>
    mod.assertHomogeneousFlyMachines([], { appName: 'demo-app' }),
  )
  const homoStopped = await capture(() =>
    mod.assertHomogeneousFlyMachines([{ ...parsed[0], state: 'stopped' }], { appName: 'demo-app' }),
  )
  const homoMixed = await capture(() =>
    mod.assertHomogeneousFlyMachines(
      [parsed[0], { ...parsed[1], imageRef: 'registry.fly.io/app:v2' }],
      { appName: 'demo-app' },
    ),
  )
  const homoBadId = await capture(() =>
    mod.assertHomogeneousFlyMachines([{ ...parsed[0], id: 'bad-id' }], { appName: 'demo-app' }),
  )
  const badJson = await capture(() => mod.parseFlyMachineList('{not-json'))
  const notArray = await capture(() => mod.parseFlyMachineList('{}'))

  const cmds = []
  let pollTurn = 0
  const runner = async (args) => {
    cmds.push(args)
    if (args[1] === 'list') {
      pollTurn++
      if (pollTurn === 1) {
        return {
          status: 0,
          stdout: JSON.stringify([
            {
              id: '0123456789abcd',
              state: 'stopped',
              instance_id: 'v1',
              config: { image: 'img:1' },
            },
          ]),
        }
      }
      return {
        status: 0,
        stdout: JSON.stringify([
          { id: '0123456789abcd', state: 'started', instance_id: 'v1', config: { image: 'img:1' } },
        ]),
      }
    }
    return { status: 0, stdout: '' }
  }

  const restarted = await mod.restartFlyMachine(
    { app: 'my-app', run: runner, restartBudgetMs: 5000, pollMs: 1 },
    '0123456789abcd',
  )

  const badAppErr = await capture(() => mod.listFlyMachines({ app: 'Bad App!', run: runner }))
  const inPlaceProv = mod.createFlyInPlaceProvider({
    app: 'my-app',
    run: runner,
    isServing: async () => true,
  })
  const noRestoreErr = await capture(() => inPlaceProv.restore(parsed[0]))

  const gtsCmds = []
  const gtsRunner = async (args) => {
    gtsCmds.push(args)
    if (args[1] === 'list') {
      return {
        status: 0,
        stdout: JSON.stringify([
          { id: '0123456789abcd', state: 'stopped', instance_id: 'v1', config: { image: 'img:1' } },
        ]),
      }
    }
    return { status: 0, stdout: '' }
  }
  const gtsProv = mod.createFlyInstanceProvider({
    app: 'my-app',
    run: gtsRunner,
    launch: async () => parsed[0],
    isServing: async () => true,
  })
  const createdMachine = await gtsProv.create(0)
  const readyOk = await gtsProv.waitReady(createdMachine, 1000)
  await gtsProv.drain(createdMachine, 2000)
  await gtsProv.destroy(createdMachine)

  console.log(
    JSON.stringify({
      durations,
      parsed,
      digestImageRef: digestList[0].imageRef,
      homoOk,
      homoEmpty,
      homoStopped,
      homoMixed,
      homoBadId,
      badJson,
      notArray,
      restarted,
      cmds,
      badAppErr,
      inPlaceName: inPlaceProv.name,
      noRestoreErr,
      gtsName: gtsProv.name,
      readyOk,
      gtsCmds,
    }),
  )
} else if (input.mode === 'rollout-sandbox') {
  const mod = await import('@molecule/api-deploy-rollout-sandbox')

  const sigterm500 = mod.sigtermNodeProcessesCommand(500)
  const sigterm2500 = mod.sigtermNodeProcessesCommand(2500)

  let mode = 'ready200'
  const srv = await startServer((req) => {
    if (mode === 'ready200' && req.url === '/health/ready')
      return { status: 200, body: '{"ok":true}' }
    if (mode === 'fallback404') {
      if (req.url === '/health/ready') return { status: 404, body: '' }
      if (req.url === '/health') return { status: 200, body: '{"ok":true}' }
    }
    if (mode === 'notReady503') return { status: 503, body: '' }
    return { status: 500, body: '' }
  })

  try {
    mode = 'ready200'
    const probeReady = await mod.probeSandboxReadiness({
      id: 'sb1',
      upstreamUrl: srv.url,
      sandbox: null,
    })
    mode = 'fallback404'
    const probeFallback = await mod.probeSandboxReadiness({
      id: 'sb1',
      upstreamUrl: srv.url,
      sandbox: null,
    })
    mode = 'notReady503'
    const probe503 = await mod.probeSandboxReadiness({
      id: 'sb1',
      upstreamUrl: srv.url,
      sandbox: null,
    })
    const probeEmpty = await mod.probeSandboxReadiness({
      id: 'sb1',
      upstreamUrl: undefined,
      sandbox: null,
    })

    const execCalls = []
    const destroyed = []
    let drainExit = 0
    const fakeSandbox = {
      id: 'sb-1',
      async exec(cmd, opts) {
        execCalls.push({ cmd, timeout: opts?.timeout })
        return { exitCode: drainExit, stdout: '', stderr: drainExit ? 'failed drain' : '' }
      },
    }
    const instProv = mod.createSandboxInstanceProvider({
      provider: {
        name: 'docker',
        async destroy(id) {
          destroyed.push(id)
        },
      },
      launch: async () => ({ sandbox: fakeSandbox, upstreamUrl: srv.url }),
      readinessPollMs: 5,
    })

    mode = 'ready200'
    const created = await instProv.create(0)
    const waited = await instProv.waitReady(created, 500)
    await instProv.drain(created, 1500)
    drainExit = 1
    const drainErr = await capture(() => instProv.drain(created, 1500))
    await instProv.destroy(created)

    console.log(
      JSON.stringify({
        constants: {
          timeout: mod.DEFAULT_SANDBOX_READINESS_TIMEOUT_MS,
          poll: mod.DEFAULT_SANDBOX_READINESS_POLL_MS,
        },
        sigterm500,
        sigterm2500,
        probes: { probeReady, probeFallback, probe503, probeEmpty },
        providerName: instProv.name,
        waited,
        execCalls,
        drainErr,
        destroyed,
      }),
    )
  } finally {
    await srv.close()
  }
} else if (input.mode === 'deploy-target-s3') {
  const mod = await import('@molecule/api-deploy-target-s3')

  const contentTypes = {
    html: mod.contentTypeFor('/index.html'),
    mjs: mod.contentTypeFor('/assets/app.mjs'),
    woff2: mod.contentTypeFor('/fonts/inter.woff2'),
    unknown: mod.contentTypeFor('/README'),
    given: mod.contentTypeFor('/file.bin', ' application/custom '),
  }

  const pathChecks = {
    ok: mod.invalidSitePath('/assets/app.js'),
    noSlash: mod.invalidSitePath('index.html'),
    tooLong: mod.invalidSitePath('/' + 'a'.repeat(800)),
    dir: mod.invalidSitePath('/assets/'),
    backslash: mod.invalidSitePath('/a\\b'),
    ctrl: mod.invalidSitePath('/a\nb'),
    dotdot: mod.invalidSitePath('/a/../b'),
    emptySeg: mod.invalidSitePath('/a//b'),
  }

  const missingBucket = await capture(() =>
    mod.createS3DeployTarget({ bucket: '', publicBaseUrl: 'https://cdn.example.com' }),
  )
  const missingUrl = await capture(() =>
    mod.createS3DeployTarget({ bucket: 'b', publicBaseUrl: '' }),
  )

  const store = new Map()
  const puts = []
  let failOnKey = null
  const mockClient = {
    async send(cmd) {
      const name = cmd.constructor.name
      const inp = cmd.input
      if (name === 'HeadObjectCommand') {
        if (!store.has(inp.Key)) {
          throw Object.assign(new Error('Not Found'), { $metadata: { httpStatusCode: 404 } })
        }
        return {}
      }
      if (name === 'PutObjectCommand') {
        if (failOnKey && inp.Key === failOnKey) throw new Error('disk full')
        if (inp.IfNoneMatch === '*' && store.has(inp.Key)) {
          throw Object.assign(new Error('Precondition Failed'), {
            $metadata: { httpStatusCode: 412 },
          })
        }
        const buf = Buffer.isBuffer(inp.Body) ? inp.Body : Buffer.from(inp.Body)
        store.set(inp.Key, {
          body: buf,
          contentType: inp.ContentType,
          cacheControl: inp.CacheControl,
        })
        puts.push({
          key: inp.Key,
          contentType: inp.ContentType,
          cacheControl: inp.CacheControl,
          ifNoneMatch: inp.IfNoneMatch,
        })
        return {}
      }
      if (name === 'ListObjectsV2Command') {
        const keys = [...store.keys()].filter((k) => k.startsWith(inp.Prefix)).sort()
        return { Contents: keys.map((Key) => ({ Key })), IsTruncated: false }
      }
      if (name === 'DeleteObjectsCommand') {
        for (const obj of inp.Delete.Objects) store.delete(obj.Key)
        return { Errors: [] }
      }
      throw new Error(`Unexpected command ${name}`)
    },
  }

  const target = mod.createS3DeployTarget({
    bucket: 'static-bucket',
    publicBaseUrl: 'https://cdn.example.com/',
    keyPrefix: '/my-sites/',
    client: mockClient,
  })

  const phases = []
  const logs = []
  const release = await target.deploy({
    siteId: 'site_1',
    releaseId: 'rel_1',
    files: [
      { path: '/index.html', body: Buffer.from('<h1>Hello</h1>') },
      { path: '/assets/app.js', body: Buffer.from('console.log(1)') },
    ],
    routing: { basePath: '/docs/', unmatchedPaths: 'spa-index' },
    onPhase: (p) => {
      phases.push(p)
    },
    log: (l) => {
      logs.push(l)
    },
  })

  const manifestRaw = JSON.parse(
    store.get('my-sites/site_1/rel_1/manifest.json').body.toString('utf8'),
  )
  delete manifestRaw.publishedAt

  const dupReleaseErr = await capture(() =>
    target.deploy({
      siteId: 'site_1',
      releaseId: 'rel_1',
      files: [{ path: '/index.html', body: Buffer.from('x') }],
      routing: { basePath: null, unmatchedPaths: '404' },
    }),
  )

  const noIndexErr = await capture(() =>
    target.deploy({
      siteId: 'site_1',
      releaseId: 'rel_2',
      files: [{ path: '/app.js', body: Buffer.from('x') }],
      routing: { basePath: null, unmatchedPaths: '404' },
    }),
  )

  failOnKey = 'my-sites/site_1/rel_fail/manifest.json'
  const abandonErr = await capture(() =>
    target.deploy({
      siteId: 'site_1',
      releaseId: 'rel_fail',
      files: [{ path: '/index.html', body: Buffer.from('hi') }],
      routing: { basePath: null, unmatchedPaths: '404' },
    }),
  )
  failOnKey = null
  const remainingAfterAbandon = [...store.keys()].sort()

  await target.deploy({
    siteId: 'site_1',
    releaseId: 'rel_2',
    files: [{ path: '/index.html', body: Buffer.from('v2') }],
    routing: { basePath: null, unmatchedPaths: '404' },
  })
  await target.remove('site_1', { keepReleaseIds: ['rel_2'] })
  const remainingAfterRemove = [...store.keys()].sort()

  console.log(
    JSON.stringify({
      contentTypes,
      pathChecks,
      missingBucket,
      missingUrl,
      release,
      phases,
      logs,
      puts: puts.slice(0, 3).sort((a, b) => a.key.localeCompare(b.key)),
      manifestRaw,
      dupReleaseErr,
      noIndexErr,
      abandonErr,
      remainingAfterAbandon,
      remainingAfterRemove,
    }),
  )
} else if (input.mode === 'staging-docker-compose') {
  const mod = await import('@molecule/api-staging-docker-compose')

  const env = {
    slug: 'feat-login',
    branch: 'feat/login',
    type: 'staging',
    name: 'staging-feat-login',
    createdAt: '2026-01-01T00:00:00.000Z',
    driver: 'docker-compose',
  }

  const artifactsDefault = mod.generateApiDeploymentArtifacts()
  const artifactsCustom = mod.generateApiDeploymentArtifacts({
    runtimeDirectory: 'api',
    runtimePaths: ['api', 'app/dist'],
    runtimeCommand: ['node', 'dist/server.js'],
    buildPackages: ['libvips-dev'],
    runtimePackages: ['libvips'],
    port: 8080,
  })
  const appDocker = mod.generateAppDockerfile({
    VITE_API_URL: 'http://localhost:4010/api',
    VITE_APP_NAME: 'Demo',
  })
  const nginx = mod.generateNginxConf()
  const composeYaml = mod.generateComposeFile(env, { apiPort: 4010, appPort: 5180, dbPort: 5440 })

  const versions = {
    v224: mod.parseComposeVersion('Docker Compose version v2.24.5'),
    short223: mod.parseComposeVersion('2.23.1'),
    none: mod.parseComposeVersion('unknown'),
    suff224: mod.isComposeVersionSufficient({ major: 2, minor: 24 }),
    suff223: mod.isComposeVersionSufficient({ major: 2, minor: 23 }),
    suff30: mod.isComposeVersionSufficient({ major: 3, minor: 0 }),
  }

  const ports = {
    p1: mod.fallbackPort(4001, 'feat-login'),
    p2: mod.fallbackPort(5174, 'feat-login'),
    p3: mod.fallbackPort(5433, 'main'),
  }

  const containerChecks = {
    healthy: [
      mod.isContainerHealthy({ Service: 'api', State: 'running', Health: 'healthy' }),
      mod.containerStatus({ Service: 'api', State: 'running', Health: 'healthy' }),
    ],
    unhealthy: [
      mod.isContainerHealthy({ Service: 'api', State: 'running', Health: 'unhealthy' }),
      mod.containerStatus({ Service: 'api', State: 'running', Health: 'unhealthy' }),
    ],
    noHealthRunning: [
      mod.isContainerHealthy({ Service: 'api', State: 'running', Health: '' }),
      mod.containerStatus({ Service: 'api', State: 'running', Health: '' }),
    ],
    missing: [mod.isContainerHealthy(undefined), mod.containerStatus(undefined)],
  }

  const badImg = await capture(() =>
    mod.generateApiDeploymentArtifacts({ nodeImage: 'node:22; rm -rf /' }),
  )
  const badPort = await capture(() => mod.generateApiDeploymentArtifacts({ port: 70000 }))
  const badPath = await capture(() =>
    mod.generateApiDeploymentArtifacts({ runtimePaths: ['../etc'] }),
  )
  const dotPath = await capture(() => mod.generateApiDeploymentArtifacts({ runtimePaths: ['.'] }))
  const badPkg = await capture(() =>
    mod.generateApiDeploymentArtifacts({ buildPackages: ['Bad_Pkg!'] }),
  )
  const followErr = await capture(() =>
    mod.provider.logs(env, { projectPath: '/tmp' }, { follow: true }),
  )
  const badSlugErr = await capture(() =>
    mod.provider.up({ ...env, slug: 'bad/slug' }, { projectPath: '/tmp' }),
  )

  // Real list() on temp staging dir
  const dir = mkdtempSync(join(tmpdir(), 'mol-stage-ref-'))
  let listed = []
  try {
    mkdirSync(join(dir, '.molecule/staging'), { recursive: true })
    writeFileSync(join(dir, '.molecule/staging/docker-compose.staging-feat-login.yml'), composeYaml)
    writeFileSync(
      join(dir, '.molecule/staging/docker-compose.staging-raw-only.yml'),
      'services:\n  api: {}\n',
    )
    listed = (await mod.provider.list({ projectPath: dir })).sort((a, b) =>
      a.slug.localeCompare(b.slug),
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }

  console.log(
    JSON.stringify({
      nodeImage: mod.NODE_DEPLOYMENT_IMAGE,
      providerName: mod.provider.name,
      artifactsDefault,
      artifactsCustom,
      appDocker,
      nginx,
      composeYaml,
      versions,
      ports,
      containerChecks,
      errors: { badImg, badPort, badPath, dotPath, badPkg, followErr, badSlugErr },
      listed,
    }),
  )
}
