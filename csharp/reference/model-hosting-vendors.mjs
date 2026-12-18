import { text as readStdin } from 'node:stream/consumers'
import fs from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import * as cloudRun from '@molecule/api-model-hosting-cloud-run'
import * as docker from '@molecule/api-model-hosting-docker'
import * as koyeb from '@molecule/api-model-hosting-koyeb'
import * as modal from '@molecule/api-model-hosting-modal'
import * as runpod from '@molecule/api-model-hosting-runpod'

const input = JSON.parse(await readStdin(process.stdin))

async function capture(fn) {
  try {
    return { value: await fn() }
  } catch (err) {
    const out = { error: err instanceof Error ? err.message : String(err) }
    if (err && typeof err === 'object') {
      if (typeof err.status === 'number') out.status = err.status
      if (typeof err.code === 'string') out.code = err.code
      if (typeof err.statusCode === 'number') out.statusCode = err.statusCode
      if (typeof err.errorKey === 'string') out.errorKey = err.errorKey
    }
    return out
  }
}

function captureSync(fn) {
  try {
    return { value: fn() }
  } catch (err) {
    const out = { error: err instanceof Error ? err.message : String(err) }
    if (err && typeof err === 'object') {
      if (typeof err.status === 'number') out.status = err.status
      if (typeof err.code === 'string') out.code = err.code
      if (typeof err.statusCode === 'number') out.statusCode = err.statusCode
      if (typeof err.errorKey === 'string') out.errorKey = err.errorKey
    }
    return out
  }
}

if (input.vendor === 'cloud-run') {
  const { baseUrl, serviceAccountJson } = input
  const parsedKey = JSON.parse(serviceAccountJson)
  const keyNoKid = { client_email: parsedKey.client_email, private_key: parsedKey.private_key }

  const cpuSpec = {
    name: 'laya',
    image: 'us-docker.pkg.dev/acme/models/laya-serve:0.3.1',
    port: 8000,
    healthPath: '/health',
    command: ['python3', '-m', 'serve', '--port', '8000'],
    env: { LAYA_PRELOAD: '1' },
    secretEnv: { LAYA_API_KEY: 'sk-top-secret' },
    accelerator: { kind: 'cpu' },
    region: 'us',
    scaling: { minInstances: 0, maxInstances: 3, idleTimeoutSeconds: 900, concurrency: 8 },
    access: 'private',
  }
  const gpuSpec = {
    name: 'qwen-gpu',
    image: 'us-docker.pkg.dev/acme/models/qwen:1.0.0',
    port: 8080,
    healthPath: '/ready',
    cpu: 2,
    memoryMb: 4096,
    accelerator: { kind: 'gpu', minVramGb: 16 },
    region: 'eu',
    scaling: { minInstances: 0, maxInstances: 2, idleTimeoutSeconds: 300 },
    access: 'public',
  }

  const readySvc = {
    name: 'projects/acme/locations/us-central1/services/laya',
    uri: 'https://laya-abc-uc.a.run.app',
    createTime: '2026-09-30T00:00:00Z',
    reconciling: false,
    terminalCondition: { type: 'Ready', state: 'CONDITION_SUCCEEDED' },
    template: {
      scaling: { minInstanceCount: 0, maxInstanceCount: 3 },
      maxInstanceRequestConcurrency: 8,
    },
  }
  const gpuSvc = {
    name: 'projects/acme/locations/europe-west4/services/qwen-gpu',
    uri: 'https://qwen-gpu-uc.a.run.app',
    reconciling: false,
    terminalCondition: { type: 'Ready', state: 'CONDITION_SUCCEEDED' },
    template: {
      containers: [{ resources: { limits: { 'nvidia.com/gpu': '1' } } }],
      nodeSelector: { accelerator: 'nvidia-l4' },
      scaling: { minInstanceCount: 1, maxInstanceCount: 2 },
    },
  }

  delete process.env.GOOGLE_CLOUD_PROJECT
  delete process.env.GOOGLE_SERVICE_ACCOUNT_JSON

  const provider = cloudRun.createProvider({
    projectId: 'acme',
    serviceAccountJson,
    runtimeServiceAccount: 'runner@acme.iam.gserviceaccount.com',
    apiBaseUrl: `${baseUrl}/cloud-run`,
    tokenUrl: `${baseUrl}/cloud-run-token`,
    pollIntervalMs: 1,
  })
  const deployLogs = []
  const updateLogs = []
  const deployNew = await capture(() =>
    provider.deploy(cpuSpec, { log: (l) => deployLogs.push(l) }),
  )
  const deployUpdate = await capture(() =>
    provider.deploy(cpuSpec, { log: (l) => updateLogs.push(l) }),
  )
  const deployTimeout = await capture(() =>
    provider.deploy({ ...cpuSpec, name: 'slow-svc' }, { timeoutMs: 25 }),
  )
  const getFound = await capture(() =>
    provider.get('projects/acme/locations/us-central1/services/laya'),
  )
  const getMissing = await capture(() =>
    provider.get('projects/acme/locations/us-central1/services/missing'),
  )
  const listed = await capture(() => provider.list())
  const scaled = await capture(() =>
    provider.scale('projects/acme/locations/us-central1/services/laya', {
      minInstances: 1,
      maxInstances: 5,
      idleTimeoutSeconds: 600,
      concurrency: 16,
    }),
  )
  const scaleMissing = await capture(() =>
    provider.scale('projects/acme/locations/us-central1/services/missing', {
      minInstances: 1,
      maxInstances: 2,
      idleTimeoutSeconds: 60,
    }),
  )
  const authPrivate1 = await capture(() =>
    provider.authHeaders('projects/acme/locations/us-central1/services/laya'),
  )
  const authPrivate2 = await capture(() =>
    provider.authHeaders('projects/acme/locations/us-central1/services/laya'),
  )
  const authPublic = await capture(() =>
    provider.authHeaders('projects/acme/locations/us-central1/services/pub-svc'),
  )
  const authMissing = await capture(() =>
    provider.authHeaders('projects/acme/locations/us-central1/services/missing'),
  )
  const removed = await capture(() =>
    provider.remove('projects/acme/locations/us-central1/services/laya'),
  )
  const err403 = await capture(() =>
    provider.get('projects/acme/locations/us-central1/services/forbidden'),
  )
  const errBadPath = await capture(() => provider.get('projects/acme/../evil'))
  const errDupPage = await capture(() =>
    cloudRun
      .createProvider({
        projectId: 'loop-proj',
        serviceAccountJson,
        apiBaseUrl: `${baseUrl}/cloud-run`,
        tokenUrl: `${baseUrl}/cloud-run-token`,
        pollIntervalMs: 1,
      })
      .list(),
  )

  const concurrentTokens = new cloudRun.GoogleTokenSource(
    () => parsedKey,
    `${baseUrl}/cloud-run-token-concurrent`,
  )
  const concurrentIds = await Promise.all([
    concurrentTokens.idToken('https://laya-abc-uc.a.run.app'),
    concurrentTokens.idToken('https://laya-abc-uc.a.run.app'),
  ])

  const tokenFailSource = new cloudRun.GoogleTokenSource(
    () => parsedKey,
    `${baseUrl}/cloud-run-token-fail`,
  )
  const tokenFail = await capture(() => tokenFailSource.accessToken())

  console.log(
    JSON.stringify({
      name: provider.name,
      capabilities: provider.capabilities,
      secrets: cloudRun.modelHostingCloudRunSecretDefinitions,
      parseValid: captureSync(() => cloudRun.parseServiceAccountKey(serviceAccountJson)),
      parseNoKid: captureSync(() => cloudRun.parseServiceAccountKey(JSON.stringify(keyNoKid))),
      parseMissing: captureSync(() => cloudRun.parseServiceAccountKey(undefined)),
      parseBadJson: captureSync(() => cloudRun.parseServiceAccountKey('{not-json')),
      parseMissingFields: captureSync(() =>
        cloudRun.parseServiceAccountKey('{"client_email":"a"}'),
      ),
      jwtWithKid: cloudRun.signServiceAccountJwt(
        parsedKey,
        { scope: cloudRun.CLOUD_PLATFORM_SCOPE },
        cloudRun.GOOGLE_TOKEN_URL,
        1000,
      ),
      jwtWithoutKid: cloudRun.signServiceAccountJwt(
        keyNoKid,
        { target_audience: 'https://laya-abc-uc.a.run.app' },
        cloudRun.GOOGLE_TOKEN_URL,
        1000,
      ),
      jwtBadKey: captureSync(() =>
        cloudRun.signServiceAccountJwt(
          { client_email: 'a@b', private_key: 'not-a-pem' },
          { scope: 'x' },
          cloudRun.GOOGLE_TOKEN_URL,
          1000,
        ),
      ),
      toRunCpu: cloudRun.toRunService(cpuSpec, 'runner@acme.iam.gserviceaccount.com'),
      toRunGpu: cloudRun.toRunService(gpuSpec),
      toRunGpuCustom: cloudRun.toRunService({
        ...gpuSpec,
        accelerator: { kind: 'gpu', minVramGb: 24, model: 'nvidia-l4-custom' },
      }),
      fromReady: cloudRun.fromRunService(readySvc),
      fromDeploying: cloudRun.fromRunService({ ...readySvc, reconciling: true }),
      fromFailed: cloudRun.fromRunService({
        ...readySvc,
        terminalCondition: {
          type: 'Ready',
          state: 'CONDITION_FAILED',
          message: 'image pull failed',
        },
      }),
      fromGpu: cloudRun.fromRunService(gpuSvc),
      badGpuRegion: await capture(() => provider.deploy({ ...gpuSpec, region: 'us-west1' })),
      missingProject: await capture(() =>
        cloudRun.createProvider({ serviceAccountJson }).deploy(cpuSpec),
      ),
      missingKey: await capture(() =>
        cloudRun
          .createProvider({
            projectId: 'acme',
            apiBaseUrl: `${baseUrl}/cloud-run`,
            tokenUrl: `${baseUrl}/cloud-run-token`,
          })
          .deploy(cpuSpec),
      ),
      deployNew,
      deployLogs,
      deployUpdate,
      updateLogs,
      deployTimeout,
      getFound,
      getMissing,
      listed,
      scaled,
      scaleMissing,
      authPrivate1,
      authPrivate2,
      authPublic,
      authMissing,
      removed,
      err403,
      errBadPath,
      errDupPage,
      concurrentIds,
      tokenFail,
    }),
  )
} else if (input.vendor === 'docker') {
  const { baseUrl, healthPort } = input
  const transport = async (method, path, body) => {
    const res = await fetch(`${baseUrl}/docker-engine${path}`, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    return { status: res.status, body: await res.text() }
  }

  const gpuSpec = {
    name: 'laya',
    image: 'ghcr.io/acme/laya-serve:0.3.1',
    port: 8000,
    healthPath: '/health',
    command: ['serve', '--workers', '2'],
    env: { LAYA_PRELOAD: '1', OVERRIDE: 'a' },
    secretEnv: { OVERRIDE: 'b', API_KEY: 'secret' },
    cpu: 2.5,
    memoryMb: 4096,
    accelerator: { kind: 'gpu', minVramGb: 16 },
    region: 'local',
    scaling: { minInstances: 1, maxInstances: 1, idleTimeoutSeconds: 0 },
    access: 'private',
    serverEnforcesAuth: true,
  }
  const cpuSpec = {
    ...gpuSpec,
    name: 'cpu-model',
    accelerator: { kind: 'cpu' },
    access: 'public',
    serverEnforcesAuth: false,
  }

  const provider = docker.createProvider({
    transport,
    publicHost: '127.0.0.1',
    bindAddress: '127.0.0.1',
    pollIntervalMs: 1,
  })

  const deployLogs = []
  const deployOk = await capture(() => provider.deploy(gpuSpec, { log: (l) => deployLogs.push(l) }))
  const deployPullStreamErr = await capture(() =>
    provider.deploy({ ...gpuSpec, name: 'pull-err', image: 'ghcr.io/acme/bad-stream:1' }),
  )
  const deployPullSingleErr = await capture(() =>
    provider.deploy({ ...gpuSpec, name: 'pull-single', image: 'ghcr.io/acme/bad-single:1' }),
  )
  const deployVanished = await capture(() => provider.deploy({ ...gpuSpec, name: 'vanished' }))
  const deployFailedState = await capture(() =>
    provider.deploy({ ...gpuSpec, name: 'oom-crashed' }),
  )
  const deployTimeout = await capture(() =>
    provider.deploy(
      { ...gpuSpec, name: 'unhealthy-slow', healthPath: '/never-healthy' },
      { timeoutMs: 200 },
    ),
  )
  const getRunning = await capture(() => provider.get('molecule-model-laya'))
  const getExited = await capture(() => provider.get('molecule-model-exited'))
  const getCreated = await capture(() => provider.get('molecule-model-created'))
  const getMissing = await capture(() => provider.get('molecule-model-missing'))
  const listed = await capture(() => provider.list())
  const scaleStop = await capture(() =>
    provider.scale('molecule-model-laya', {
      minInstances: 0,
      maxInstances: 1,
      idleTimeoutSeconds: 0,
    }),
  )
  const scaleStart = await capture(() =>
    provider.scale('molecule-model-laya', {
      minInstances: 1,
      maxInstances: 1,
      idleTimeoutSeconds: 0,
    }),
  )
  const scaleMissing = await capture(() =>
    provider.scale('molecule-model-missing', {
      minInstances: 1,
      maxInstances: 1,
      idleTimeoutSeconds: 0,
    }),
  )
  const removed = await capture(() => provider.remove('molecule-model-laya'))
  const auth = await capture(() => provider.authHeaders('molecule-model-laya'))
  const errJson = await capture(() => provider.get('molecule-model-err-json'))
  const errPlain = await capture(() => provider.get('molecule-model-err-plain'))

  console.log(
    JSON.stringify({
      name: provider.name,
      capabilities: provider.capabilities,
      secrets: docker.modelHostingDockerSecretDefinitions,
      splitTagged: docker.splitImage('ghcr.io/acme/laya-serve:0.3.1'),
      splitRegistryPort: docker.splitImage('localhost:5000/laya'),
      splitDigest: docker.splitImage('laya@sha256:abc'),
      createBodyGpu: docker.toCreateBody(gpuSpec, '127.0.0.1', 1),
      createBodyGpuAll: docker.toCreateBody(gpuSpec, '0.0.0.0', -1),
      createBodyCpu: docker.toCreateBody(cpuSpec, '0.0.0.0', 1),
      refuseScaleZero: await capture(() =>
        provider.deploy({
          ...gpuSpec,
          scaling: { minInstances: 0, maxInstances: 1, idleTimeoutSeconds: 0 },
        }),
      ),
      refusePrivateNoAuth: await capture(() =>
        provider.deploy({ ...gpuSpec, serverEnforcesAuth: false }),
      ),
      deployOk,
      deployLogs,
      deployPullStreamErr,
      deployPullSingleErr,
      deployVanished,
      deployFailedState,
      deployTimeout,
      getRunning,
      getExited,
      getCreated,
      getMissing,
      listed,
      scaleStop,
      scaleStart,
      scaleMissing,
      removed,
      auth,
      errJson,
      errPlain,
      healthPort,
    }),
  )
} else if (input.vendor === 'koyeb') {
  const { baseUrl } = input
  const spec = {
    name: 'laya',
    image: 'ghcr.io/acme/laya-serve:0.3.1',
    port: 8000,
    healthPath: '/health',
    command: ['serve', '--port', '8000'],
    env: { LAYA_PRELOAD: '1' },
    secretEnv: { LAYA_API_KEY: 'k' },
    accelerator: { kind: 'cpu' },
    region: 'eu',
    scaling: { minInstances: 0, maxInstances: 2, idleTimeoutSeconds: 600, concurrency: 4 },
    access: 'private',
    serverEnforcesAuth: true,
  }
  const gpuSpec = {
    ...spec,
    name: 'laya-gpu',
    accelerator: { kind: 'gpu', minVramGb: 40 },
    region: 'us',
    scaling: { minInstances: 1, maxInstances: 2, idleTimeoutSeconds: 600 },
  }

  delete process.env.KOYEB_API_TOKEN

  const provider = koyeb.createProvider({
    apiToken: 'koyeb-tok',
    apiBaseUrl: `${baseUrl}/koyeb`,
    pollIntervalMs: 1,
  })
  const createLogs = []
  const updateLogs = []
  const deployCreate = await capture(() =>
    provider.deploy(spec, { log: (l) => createLogs.push(l) }),
  )
  const deployUpdate = await capture(() =>
    provider.deploy(spec, { log: (l) => updateLogs.push(l) }),
  )
  const deployUnhealthy = await capture(() => provider.deploy({ ...spec, name: 'broken-svc' }))
  const deployTimeout = await capture(() =>
    provider.deploy({ ...spec, name: 'slow-svc' }, { timeoutMs: 20 }),
  )
  const getFound = await capture(() => provider.get('s1'))
  const getMissing = await capture(() => provider.get('missing'))
  const listed = await capture(() => provider.list())
  const scaled = await capture(() =>
    provider.scale('s1', {
      minInstances: 0,
      maxInstances: 4,
      idleTimeoutSeconds: 900,
      concurrency: 8,
    }),
  )
  const scaleMissing = await capture(() =>
    provider.scale('missing', { minInstances: 1, maxInstances: 2, idleTimeoutSeconds: 300 }),
  )
  const removed = await capture(() => provider.remove('s1'))
  const removeMissing = await capture(() => provider.remove('missing'))
  const auth = await capture(() => provider.authHeaders('s1'))
  const err400 = await capture(() => provider.get('err-400'))
  const err500 = await capture(() => provider.get('err-500'))

  console.log(
    JSON.stringify({
      name: provider.name,
      capabilities: provider.capabilities,
      secrets: koyeb.modelHostingKoyebSecretDefinitions,
      defCpu: koyeb.toDefinition(spec, 'fra', 'large'),
      defGpu: koyeb.toDefinition(gpuSpec, 'was', 'large'),
      instCpu: koyeb.instanceTypeFor(spec, 'large'),
      instL4: koyeb.instanceTypeFor(
        { ...spec, accelerator: { kind: 'gpu', minVramGb: 16 } },
        'large',
      ),
      instA100: koyeb.instanceTypeFor(
        { ...spec, accelerator: { kind: 'gpu', minVramGb: 40 } },
        'large',
      ),
      instH200: koyeb.instanceTypeFor(
        { ...spec, accelerator: { kind: 'gpu', minVramGb: 100 } },
        'large',
      ),
      instNamed: koyeb.instanceTypeFor(
        {
          ...spec,
          accelerator: { kind: 'gpu', minVramGb: 16, model: 'gpu-nvidia-rtx-4000-sff-ada' },
        },
        'large',
      ),
      instTooBig: captureSync(() =>
        koyeb.instanceTypeFor({ ...spec, accelerator: { kind: 'gpu', minVramGb: 500 } }, 'large'),
      ),
      statuses: [
        'HEALTHY',
        'PAUSED',
        'UNHEALTHY',
        'DELETING',
        'DELETED',
        'STARTING',
        'DEGRADED',
        'PAUSING',
        'RESUMING',
        undefined,
      ].map((s) => [s ?? null, koyeb.statusOf(s)]),
      refusePrivateNoAuth: await capture(() =>
        provider.deploy({ ...spec, serverEnforcesAuth: false }),
      ),
      missingToken: await capture(() =>
        koyeb.createProvider({ apiBaseUrl: `${baseUrl}/koyeb` }).get('s1'),
      ),
      deployCreate,
      createLogs,
      deployUpdate,
      updateLogs,
      deployUnhealthy,
      deployTimeout,
      getFound,
      getMissing,
      listed,
      scaled,
      scaleMissing,
      removed,
      removeMissing,
      auth,
      err400,
      err500,
    }),
  )
} else if (input.vendor === 'modal') {
  const { baseUrl } = input
  const origFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const parsed = new URL(String(url))
    if (parsed.hostname.endsWith('.modal.run')) {
      const headers = new Headers(init?.headers)
      headers.set('x-modal-host', parsed.hostname)
      return origFetch(`${baseUrl}/modal-health${parsed.pathname}${parsed.search}`, {
        ...init,
        headers,
      })
    }
    return origFetch(url, init)
  }

  delete process.env.MODAL_TOKEN_ID
  delete process.env.MODAL_TOKEN_SECRET
  delete process.env.MODAL_WORKSPACE
  delete process.env.MODAL_ENVIRONMENT
  delete process.env.MODAL_ENVIRONMENT_SUFFIX
  delete process.env.MODAL_PROXY_TOKEN_ID
  delete process.env.MODAL_PROXY_TOKEN_SECRET

  const spec = {
    name: 'kev',
    image: 'ghcr.io/acme/kev-serve:0.8.2',
    command: ['kev-serve', '--port', '8000'],
    port: 8000,
    healthPath: '/health',
    env: { KEV_PRELOAD: '1' },
    secretEnv: { LAYA_API_KEY: 'sk-test', SECOND_SECRET: 's2' },
    cpu: 2,
    memoryMb: 8192,
    accelerator: { kind: 'gpu', minVramGb: 16 },
    region: 'us',
    scaling: { minInstances: 0, maxInstances: 2, idleTimeoutSeconds: 300, concurrency: 4 },
    access: 'private',
    serverEnforcesAuth: true,
  }
  const pubSpec = {
    name: 'pub-cpu',
    image: 'ghcr.io/acme/cpu:1',
    command: ['serve'],
    port: 8080,
    healthPath: '/pub-health',
    accelerator: { kind: 'cpu' },
    region: 'us-east',
    scaling: { minInstances: 1, maxInstances: 2, idleTimeoutSeconds: 60 },
    access: 'public',
  }

  const runs = []
  let appListPayload = JSON.stringify([
    { app_id: 'ap-1', description: 'kev', state: 'deployed', created_at: '2026-09-30T00:00:00Z' },
    { app_id: 'ap-2', description: 'old', state: 'stopped' },
    {
      app_id: 'ap-3',
      description: 'pub-cpu',
      state: 'deployed',
      created_at: '2026-09-30T01:00:00Z',
    },
  ])
  let deployFail = false
  let stopResult = { code: 0, stdout: '', stderr: '' }
  const runner = async (bin, args, opts) => {
    let capturedSource = null
    if (args[0] === 'deploy' && opts.cwd) {
      capturedSource = await readFile(join(opts.cwd, 'app.py'), 'utf8')
    }
    runs.push({
      bin,
      args,
      env: opts.env,
      hasTempCwd: Boolean(opts.cwd && opts.cwd.includes('mol-model-hosting-modal-')),
      capturedSource,
      rawCwd: opts.cwd ?? null,
    })
    if (args[0] === 'deploy') {
      return deployFail
        ? { code: 1, stdout: '', stderr: 'image not found with secret' }
        : { code: 0, stdout: 'Deployed', stderr: '' }
    }
    if (args[0] === 'app' && args[1] === 'list') {
      return { code: 0, stdout: appListPayload, stderr: '' }
    }
    if (args[0] === 'app' && args[1] === 'stop') {
      return stopResult
    }
    return { code: 0, stdout: '', stderr: '' }
  }

  const provider = modal.createProvider({
    tokenId: 'ak-id',
    tokenSecret: 'as-secret',
    workspace: 'acme',
    environment: 'staging',
    environmentSuffix: 'stg',
    proxyTokenId: 'epk-id',
    proxyTokenSecret: 'eps-secret',
    addPython: '3.12',
    pollIntervalMs: 1,
    runner,
  })

  const privLogs = []
  const deployPriv = await capture(() => provider.deploy(spec, { log: (l) => privLogs.push(l) }))
  const tempCleaned = await stat(runs[0].rawCwd).then(
    () => false,
    () => true,
  )
  const deployPub = await capture(() => provider.deploy(pubSpec))
  const listed = await capture(() => provider.list())
  const getKev = await capture(() => provider.get('kev'))
  const getMissing = await capture(() => provider.get('missing'))
  const scaled = await capture(() =>
    provider.scale('kev', { minInstances: 1, maxInstances: 4, idleTimeoutSeconds: 600 }),
  )
  const scaleConcurrency = await capture(() =>
    provider.scale('kev', {
      minInstances: 1,
      maxInstances: 4,
      idleTimeoutSeconds: 600,
      concurrency: 2,
    }),
  )
  const scaleBadBounds = await capture(() =>
    provider.scale('kev', { minInstances: 5, maxInstances: 2, idleTimeoutSeconds: 600 }),
  )
  const scaleMissing = await capture(() =>
    provider.scale('missing', { minInstances: 1, maxInstances: 2, idleTimeoutSeconds: 60 }),
  )
  const authPriv = await capture(() => provider.authHeaders('kev'))
  const authPub = await capture(() => provider.authHeaders('pub-cpu'))
  const authUnknownNoProxy = await capture(() =>
    modal
      .createProvider({ tokenId: 'ak', tokenSecret: 'as', workspace: 'acme', runner })
      .authHeaders('unknown'),
  )
  const removed = await capture(() => provider.remove('kev'))
  stopResult = { code: 1, stdout: '', stderr: 'App already stopped' }
  const removeAlreadyStopped = await capture(() => provider.remove('kev'))
  stopResult = { code: 2, stdout: '', stderr: 'permission denied' }
  const removeHardError = await capture(() => provider.remove('kev'))
  stopResult = { code: 0, stdout: '', stderr: '' }

  deployFail = true
  const deployCliErr = await capture(() => provider.deploy(spec))
  deployFail = false

  const deployTimeout = await capture(() =>
    provider.deploy(
      { ...pubSpec, name: 'slow-ep', healthPath: '/never-healthy' },
      { timeoutMs: 200 },
    ),
  )

  appListPayload = '{not-json'
  const badList = await capture(() => provider.list())
  appListPayload = '[]'

  const estimateGpuZero = await capture(() =>
    provider.estimate(spec, { requestsPerDay: 5000, busyMsPerRequest: 200 }),
  )
  const estimateGpuWarm = await capture(() =>
    provider.estimate(
      {
        ...spec,
        accelerator: { kind: 'gpu', minVramGb: 20 },
        scaling: { ...spec.scaling, minInstances: 1 },
      },
      { requestsPerDay: 5000, busyMsPerRequest: 200 },
    ),
  )
  const estimateCpuEu = await capture(() =>
    provider.estimate(pubSpec, { requestsPerDay: 5000, busyMsPerRequest: 1000 }),
  )
  const estimateUnpriced = await capture(() =>
    provider.estimate(
      { ...spec, accelerator: { kind: 'gpu', minVramGb: 80, model: 'H100' } },
      { requestsPerDay: 1, busyMsPerRequest: 1 },
    ),
  )

  console.log(
    JSON.stringify({
      name: provider.name,
      capabilities: provider.capabilities,
      secrets: modal.modelHostingModalSecretDefinitions,
      toPythonValues: [
        modal.toPython(null),
        modal.toPython(true),
        modal.toPython(false),
        modal.toPython(42),
        modal.toPython(1.5),
        modal.toPython('a "b"\nc'),
        modal.toPython([1, 'x', true]),
        modal.toPython({ a: [1, 2], b: null }),
      ],
      gpuChoices: [
        modal.gpuFor({ ...spec, accelerator: { kind: 'cpu' } }),
        modal.gpuFor({ ...spec, accelerator: { kind: 'gpu', minVramGb: 16 } }),
        modal.gpuFor({ ...spec, accelerator: { kind: 'gpu', minVramGb: 20 } }),
        modal.gpuFor({ ...spec, accelerator: { kind: 'gpu', minVramGb: 16, model: 'A10' } }),
      ],
      gpuTooBig: captureSync(() =>
        modal.gpuFor({ ...spec, accelerator: { kind: 'gpu', minVramGb: 500 } }),
      ),
      urls: [
        modal.endpointUrl({ workspace: 'acme' }, 'kev'),
        modal.endpointUrl({ workspace: 'acme', environmentSuffix: 'prod' }, 'kev'),
        modal.endpointUrl({}, 'kev'),
      ],
      badUrl: captureSync(() => modal.endpointUrl({ workspace: 'bad_ws' }, 'kev')),
      multipliers: [
        modal.regionMultiplier('us'),
        modal.regionMultiplier('eu'),
        modal.regionMultiplier('us-east'),
      ],
      fromAppDeployed: modal.fromAppRow(
        { description: 'kev', state: 'deployed', created_at: '2026-09-30T00:00:00Z' },
        { workspace: 'acme' },
      ),
      fromAppStopped: modal.fromAppRow(
        { description: 'old', state: 'stopped' },
        { workspace: 'acme' },
      ),
      fromAppEmpty: modal.fromAppRow({ state: 'deployed' }, { workspace: 'acme' }),
      appSourcePriv: modal.appSource(spec, { addPython: '3.12', startupTimeoutSeconds: 600 }),
      appSourcePub: modal.appSource(pubSpec, { startupTimeoutSeconds: 300 }),
      appSourceNoCmd: captureSync(() =>
        modal.appSource({ ...spec, command: undefined }, { startupTimeoutSeconds: 600 }),
      ),
      missingTokens: await capture(() =>
        modal.createProvider({ workspace: 'acme', runner }).deploy(pubSpec),
      ),
      missingWorkspace: await capture(() =>
        modal.createProvider({ tokenId: 'ak', tokenSecret: 'as', runner }).deploy(pubSpec),
      ),
      missingProxyTokens: await capture(() =>
        modal
          .createProvider({ tokenId: 'ak', tokenSecret: 'as', workspace: 'acme', runner })
          .deploy(spec),
      ),
      tempCleaned,
      runs: runs.map(({ rawCwd: _drop, ...rest }) => rest),
      deployPriv,
      privLogs,
      deployPub,
      listed,
      getKev,
      getMissing,
      scaled,
      scaleConcurrency,
      scaleBadBounds,
      scaleMissing,
      authPriv,
      authPub,
      authUnknownNoProxy,
      removed,
      removeAlreadyStopped,
      removeHardError,
      deployCliErr,
      deployTimeout,
      badList,
      estimateGpuZero,
      estimateGpuWarm,
      estimateCpuEu,
      estimateUnpriced,
    }),
  )
} else if (input.vendor === 'runpod') {
  const { baseUrl } = input
  const spec = {
    name: 'jeff',
    image: 'ghcr.io/acme/jeff-serve:0.8b',
    port: 8000,
    healthPath: '/ping',
    command: ['python', 'server.py'],
    env: { JEFF_CHECKPOINT: 'checkpoints/jeff-0.8b' },
    secretEnv: { MODEL_SECRET: 's1' },
    accelerator: { kind: 'gpu', minVramGb: 16 },
    region: 'us',
    scaling: { minInstances: 0, maxInstances: 2, idleTimeoutSeconds: 60, concurrency: 3 },
    access: 'private',
  }

  delete process.env.RUNPOD_API_KEY

  const provider = runpod.createProvider({
    apiKey: 'rpa-secret-key',
    restBaseUrl: `${baseUrl}/runpod-rest`,
    graphqlUrl: `${baseUrl}/runpod-graphql`,
    endpointUrlTemplate: `${baseUrl}/runpod-ep/{id}`,
    pollIntervalMs: 300,
  })

  const createLogs = []
  const updateLogs = []
  const deployCreate = await capture(() =>
    provider.deploy(spec, { log: (l) => createLogs.push(l) }),
  )
  const deployUpdate = await capture(() =>
    provider.deploy({ ...spec, region: 'eu' }, { log: (l) => updateLogs.push(l) }),
  )
  const deployTimeout = await capture(() =>
    provider.deploy({ ...spec, name: 'slow-ep', healthPath: '/never-healthy' }, { timeoutMs: 200 }),
  )
  const getReady = await capture(() => provider.get('ep1'))
  const getZero = await capture(() => provider.get('ep-zero'))
  const getMissing = await capture(() => provider.get('missing'))
  const listed = await capture(() => provider.list())
  const scaled = await capture(() =>
    provider.scale('ep1', {
      minInstances: 1,
      maxInstances: 4,
      idleTimeoutSeconds: 9999,
      concurrency: 6,
    }),
  )
  const scaleMissing = await capture(() =>
    provider.scale('missing', { minInstances: 1, maxInstances: 2, idleTimeoutSeconds: 60 }),
  )
  const removed = await capture(() => provider.remove('ep1'))
  const removeMissing = await capture(() => provider.remove('missing'))
  const auth = await capture(() => provider.authHeaders('ep1'))
  const errRest500 = await capture(() => provider.get('err-500'))
  const errNonJson = await capture(() => provider.get('err-nonjson'))
  const errGraphql = await capture(() =>
    runpod
      .createProvider({
        apiKey: 'rpa-secret-key',
        restBaseUrl: `${baseUrl}/runpod-rest`,
        graphqlUrl: `${baseUrl}/runpod-graphql-err`,
        endpointUrlTemplate: `${baseUrl}/runpod-ep/{id}`,
        pollIntervalMs: 1,
      })
      .deploy({ ...spec, name: 'gql-fail' }),
  )

  console.log(
    JSON.stringify({
      name: provider.name,
      capabilities: provider.capabilities,
      secrets: runpod.modelHostingRunPodSecretDefinitions,
      gqlLiteral: runpod.toGraphQLLiteral({
        name: 'a "b"',
        workersMin: 0,
        flag: true,
        empty: null,
        arr: [1, 'x'],
        nested: { k: 'v' },
        skip: undefined,
      }),
      gqlBadKey: captureSync(() => runpod.toGraphQLLiteral({ 'bad-key': 1 })),
      gpuIds: [
        runpod.gpuIdsFor(spec),
        runpod.gpuIdsFor({ ...spec, accelerator: { kind: 'gpu', minVramGb: 20 } }),
        runpod.gpuIdsFor({ ...spec, accelerator: { kind: 'gpu', minVramGb: 48 } }),
        runpod.gpuIdsFor({ ...spec, accelerator: { kind: 'gpu', minVramGb: 80 } }),
        runpod.gpuIdsFor({ ...spec, accelerator: { kind: 'gpu', minVramGb: 16, model: 'ADA_24' } }),
      ],
      gpuCpuErr: captureSync(() => runpod.gpuIdsFor({ ...spec, accelerator: { kind: 'cpu' } })),
      gpuTooBig: captureSync(() =>
        runpod.gpuIdsFor({ ...spec, accelerator: { kind: 'gpu', minVramGb: 500 } }),
      ),
      templateBody: runpod.toTemplate(spec, 20),
      templateNoCmd: runpod.toTemplate({ ...spec, command: undefined }, 30),
      refuseCpu: await capture(() => provider.deploy({ ...spec, accelerator: { kind: 'cpu' } })),
      missingKey: await capture(() =>
        runpod.createProvider({ restBaseUrl: `${baseUrl}/runpod-rest` }).authHeaders('ep1'),
      ),
      deployCreate,
      createLogs,
      deployUpdate,
      updateLogs,
      deployTimeout,
      getReady,
      getZero,
      getMissing,
      listed,
      scaled,
      scaleMissing,
      removed,
      removeMissing,
      auth,
      errRest500,
      errNonJson,
      errGraphql,
    }),
  )
} else {
  throw new Error(`Unknown vendor: ${input.vendor}`)
}
