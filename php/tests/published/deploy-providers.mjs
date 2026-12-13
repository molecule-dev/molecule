import {
  createProvider as createDefaultRollout,
  describeRolloutResult,
  resolveRolloutPolicy,
  RolloutAbortedError,
} from '@molecule/api-deploy-rollout-default'
import {
  assertHomogeneousFlyMachines,
  createFlyInPlaceProvider,
  createFlyInstanceProvider,
  parseFlyDurationMs,
  parseFlyMachineList,
  restartFlyMachine,
  serviceCheckGraceMs,
} from '@molecule/api-deploy-rollout-fly'
import {
  createSandboxInstanceProvider,
  probeSandboxReadiness,
  sigtermNodeProcessesCommand,
} from '@molecule/api-deploy-rollout-sandbox'
import {
  contentTypeFor,
  createS3DeployTarget,
  invalidSitePath,
} from '@molecule/api-deploy-target-s3'

const kind = process.argv[2]
const normalize = (v) => JSON.parse(JSON.stringify(v))

if (kind === 'deploy-rollout-default') {
  const rollout = createDefaultRollout()
  const events = []
  let clock = 1000
  const now = () => clock
  const sleep = async (ms) => {
    clock += ms
  }

  let probeCount = 0
  const gtsOutcome = await rollout.run({
    provider: {
      name: 'fake',
      create: async (i) => {
        const inst = { id: `new-${i}`, upstreamUrl: `http://new-${i}` }
        events.push(`create:${inst.id}`)
        return inst
      },
      waitReady: async (inst) => {
        events.push(`waitReady:${inst.id}`)
        return true
      },
      join: async (inst) => {
        events.push(`join:${inst.id}`)
      },
      leave: async (inst) => {
        events.push(`leave:${inst.id}`)
      },
      drain: async (inst, ms) => {
        events.push(`drain:${inst.id}:${ms}`)
      },
      destroy: async (inst) => {
        events.push(`destroy:${inst.id}`)
      },
      isServing: async () => {
        probeCount++
        return true
      },
    },
    current: [{ id: 'old-1', upstreamUrl: 'http://old-1' }],
    primaryServing: true,
    policy: { replicas: 2, soakMs: 4000, soakProbeMs: 2000, drainMs: 5000 },
    now,
    sleep,
  })

  // Test in-place rollback on failure
  const ipEvents = []
  let ipAbort = null
  try {
    await rollout.runInPlace({
      machines: [{ id: 'm1' }, { id: 'm2' }],
      probeServing: async () => true,
      apply: async (m) => {
        ipEvents.push(`apply:${m.id}`)
        if (m.id === 'm2') throw new Error('boom')
      },
      rollback: async (m) => {
        ipEvents.push(`rollback:${m.id}`)
      },
      policy: { minHealthy: 1 },
      now,
      sleep,
    })
  } catch (e) {
    if (e instanceof RolloutAbortedError) {
      ipAbort = {
        errorKey: e.errorKey,
        role: e.role,
        failed: e.failed,
        rolledBack: e.rolledBack,
        message: e.message,
      }
    }
  }

  console.log(
    JSON.stringify(
      normalize({
        name: rollout.name,
        policy: resolveRolloutPolicy({ maxUnavailable: 1, soakMs: 10000 }, 3),
        desc: describeRolloutResult(gtsOutcome, 2),
        descOne: describeRolloutResult(gtsOutcome, 1),
        gtsOutcome,
        events,
        probeCount,
        ipEvents,
        ipAbort,
      }),
    ),
  )
} else if (kind === 'deploy-rollout-fly') {
  const rawList = JSON.stringify([
    {
      id: '148ed12345abcd',
      state: 'started',
      instance_id: '01J1',
      config: {
        image: 'registry.fly.io/my-app:v1',
        services: [{ checks: [{ grace_period: '15s' }, { grace_period: '1m30s' }] }],
      },
    },
    {
      id: '248ed12345abce',
      state: 'started',
      version: '01J2',
      image_ref: { registry: 'registry.fly.io', repository: 'my-app', tag: 'v1' },
    },
  ])
  const machines = parseFlyMachineList(rawList)
  const homo = assertHomogeneousFlyMachines(machines, { appName: 'my-app' })

  const flyCalls = []
  let restartPoll = 0
  const run = async (args) => {
    flyCalls.push(args)
    if (args[0] === 'machine' && args[1] === 'list') {
      restartPoll++
      const state = restartPoll === 1 ? 'stopped' : 'started'
      return {
        status: 0,
        stdout: JSON.stringify([
          {
            id: '148ed12345abcd',
            state,
            instance_id: '01J1',
            config: { image: 'registry.fly.io/my-app:v1' },
          },
        ]),
        stderr: '',
      }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
  const restarted = await restartFlyMachine(
    { app: 'my-app', run, restartBudgetMs: 5000, pollMs: 1 },
    '148ed12345abcd',
  )

  const instCalls = []
  const instRun = async (args) => {
    instCalls.push(args)
    if (args[0] === 'machine' && args[1] === 'list') {
      return {
        status: 0,
        stdout: JSON.stringify([{ id: '148ed12345abcd', state: 'stopped' }]),
        stderr: '',
      }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
  const ipProvider = createFlyInPlaceProvider({
    app: 'my-app',
    run: instRun,
    isServing: async () => true,
    restore: async () => {},
  })
  const gtsProvider = createFlyInstanceProvider({
    app: 'my-app',
    run: instRun,
    launch: async () => machines[0],
    isServing: async () => true,
  })
  await gtsProvider.drain(machines[0], 5000)
  await gtsProvider.destroy(machines[0])

  let mixedErr = ''
  try {
    assertHomogeneousFlyMachines(
      [machines[0], { ...machines[1], imageRef: 'registry.fly.io/my-app:v2' }],
      { appName: 'my-app' },
    )
  } catch (e) {
    mixedErr = e.message
  }

  console.log(
    JSON.stringify(
      normalize({
        durations: ['500ms', '5s', '1m30s', '1h2m3s', 'bad', ' 5s '].map(parseFlyDurationMs),
        grace: serviceCheckGraceMs({
          config: { services: [{ checks: [{ grace_period: '5s' }, { grace_period: '1m' }] }] },
        }),
        machines,
        homo,
        restarted,
        flyCalls,
        ipName: ipProvider.name,
        gtsName: gtsProvider.name,
        instCalls,
        mixedErr,
      }),
    ),
  )
} else if (kind === 'deploy-rollout-sandbox') {
  const fetchCalls = []
  const routes = [
    { status: 404, body: '' },
    { status: 200, body: 'ok' },
    { status: 200, body: 'ready' },
  ]
  globalThis.fetch = async (url) => {
    fetchCalls.push(String(url))
    const next = routes.shift()
    return new Response(next.body, { status: next.status })
  }

  const probeFallback = await probeSandboxReadiness(
    { id: 'sb-1', upstreamUrl: 'http://sb-1.test/', sandbox: null },
    1000,
  )
  const probeDirect = await probeSandboxReadiness(
    { id: 'sb-2', upstreamUrl: 'http://sb-2.test', sandbox: null },
    1000,
  )

  const execCalls = []
  const destroyed = []
  const fakeSandbox = {
    id: 'sb-new',
    exec: async (cmd, opts) => {
      execCalls.push({ cmd, timeout: opts?.timeout })
      return { exitCode: 0, stdout: '', stderr: '' }
    },
  }
  const instProvider = createSandboxInstanceProvider({
    provider: {
      name: 'docker',
      destroy: async (id) => {
        destroyed.push(id)
      },
    },
    launch: async (i) => ({
      sandbox: { ...fakeSandbox, id: `sb-${i}` },
      upstreamUrl: `http://sb-${i}.test`,
    }),
    readinessProbe: async () => true,
  })
  const created = await instProvider.create(0)
  const ready = await instProvider.waitReady(created, 1000)
  await instProvider.drain(created, 5000)
  await instProvider.destroy(created)

  console.log(
    JSON.stringify(
      normalize({
        sigtermCmd: sigtermNodeProcessesCommand(5000),
        probeFallback,
        probeDirect,
        fetchCalls,
        providerName: instProvider.name,
        createdId: created.id,
        createdUrl: created.upstreamUrl,
        ready,
        execCalls,
        destroyed,
      }),
    ),
  )
} else if (kind === 'deploy-target-s3') {
  const s3Calls = []
  const client = {
    send: async (cmd) => {
      const name = cmd.constructor.name
      const input = cmd.input
      s3Calls.push({
        cmd: name,
        bucket: input.Bucket,
        key: input.Key ?? null,
        prefix: input.Prefix ?? null,
        contentType: input.ContentType ?? null,
        cacheControl: input.CacheControl ?? null,
        ifNoneMatch: input.IfNoneMatch ?? null,
        deleteKeys: input.Delete?.Objects?.map((o) => o.Key) ?? null,
      })
      if (name === 'HeadObjectCommand') {
        const err = new Error('NotFound')
        err.$metadata = { httpStatusCode: 404 }
        throw err
      }
      if (name === 'ListObjectsV2Command') {
        return {
          Contents: [
            { Key: 'sites/app1/rel_old/files/index.html' },
            { Key: 'sites/app1/rel_keep/files/index.html' },
          ],
          IsTruncated: false,
        }
      }
      return {}
    },
  }

  const target = createS3DeployTarget({
    bucket: 'static-bucket',
    publicBaseUrl: 'https://cdn.example.com/',
    client,
  })

  const phases = []
  const logs = []
  const release = await target.deploy({
    siteId: 'app1',
    releaseId: 'rel_1',
    files: [
      { path: '/index.html', body: Buffer.from('<h1>Hi</h1>') },
      { path: '/assets/app.js', body: Buffer.from('console.log(1)') },
    ],
    routing: { basePath: '/docs/', unmatchedPaths: 'spa' },
    onPhase: (p) => phases.push(p),
    log: (l) => logs.push(l),
  })
  await target.remove('app1', { keepReleaseIds: ['rel_keep'] })

  let missingIndexErr = null
  try {
    await target.deploy({
      siteId: 'app1',
      releaseId: 'rel_2',
      files: [{ path: '/app.js', body: Buffer.from('x') }],
      routing: { basePath: null, unmatchedPaths: '404' },
    })
  } catch (e) {
    missingIndexErr = { code: e.code, message: e.message }
  }

  console.log(
    JSON.stringify(
      normalize({
        contentTypes: ['/index.html', '/a/b.js', '/a/style.CSS', '/a/noext', '/a/icon.svg'].map(
          (p) => contentTypeFor(p),
        ),
        customCt: contentTypeFor('/x.bin', ' application/custom '),
        invalidPaths: ['no-slash', '/dir/', '/a\\b', '/a//b', '/a/../b', '/ok.html'].map(
          invalidSitePath,
        ),
        release,
        phases,
        logs,
        missingIndexErr,
        s3Calls,
      }),
    ),
  )
}
