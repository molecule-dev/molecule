import {
  createProvider as createCloudRun,
  fromRunService,
  parseServiceAccountKey,
  signServiceAccountJwt,
  toRunService,
} from '@molecule/api-model-hosting-cloud-run'
import {
  createProvider as createDocker,
  splitImage,
  toCreateBody,
} from '@molecule/api-model-hosting-docker'
import {
  createProvider as createKoyeb,
  instanceTypeFor,
  statusOf,
  toDefinition,
} from '@molecule/api-model-hosting-koyeb'
import {
  appSource,
  createProvider as createModal,
  endpointUrl,
  fromAppRow,
  gpuFor,
  toPython,
} from '@molecule/api-model-hosting-modal'
import {
  createProvider as createRunPod,
  gpuIdsFor,
  toGraphQLLiteral,
  toTemplate,
} from '@molecule/api-model-hosting-runpod'

const kind = process.argv[2]
const normalize = (v) => JSON.parse(JSON.stringify(v))

function mockFetch(routes) {
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase()
    const headers = {}
    if (init.headers instanceof Headers) {
      init.headers.forEach((v, k) => {
        headers[k.toLowerCase()] = v
      })
    } else if (init.headers) {
      for (const [k, v] of Object.entries(init.headers)) {
        headers[k.toLowerCase()] = String(v)
      }
    }
    const body = typeof init.body === 'string' ? init.body : null
    calls.push({ method, url: String(url), headers, body })
    const next = routes.shift()
    if (!next) throw new Error(`Unexpected fetch: ${method} ${url}`)
    const status = next.status ?? 200
    const respHeaders = new Headers(next.headers ?? { 'content-type': 'application/json' })
    const text =
      status === 204
        ? null
        : typeof next.body === 'string'
          ? next.body
          : JSON.stringify(next.body ?? {})
    return new Response(text, { status, headers: respHeaders })
  }
  return calls
}

if (kind === 'model-hosting-cloud-run') {
  const saJson = process.env.TEST_SA_JSON
  const key = parseServiceAccountKey(saJson)
  const jwt = signServiceAccountJwt(
    key,
    { scope: 'https://www.googleapis.com/auth/cloud-platform' },
    'https://oauth.test/token',
    1700000000,
  )

  const spec = {
    name: 'embed-v1',
    image: 'us-docker.pkg.dev/proj/models/embed:1.0',
    port: 8080,
    healthPath: '/healthz',
    region: 'us',
    accelerator: { kind: 'gpu', minVramGb: 16 },
    scaling: { minInstances: 0, maxInstances: 3, idleTimeoutSeconds: 60, concurrency: 8 },
    access: 'private',
    serverEnforcesAuth: false,
    env: { MODEL_ID: 'bge-small' },
    secretEnv: { HF_TOKEN: 'hf_tok' },
    command: ['python', '-m', 'server'],
  }
  const runBody = toRunService(spec, 'runner@proj.iam.gserviceaccount.com')
  const fullName = 'projects/my-proj/locations/us-central1/services/embed-v1'
  const readySvc = {
    name: fullName,
    uri: 'https://embed-v1-abc.a.run.app',
    createTime: '2026-12-01T00:00:00Z',
    reconciling: false,
    invokerIamDisabled: false,
    labels: { 'managed-by': 'molecule-model-hosting' },
    terminalCondition: { state: 'CONDITION_SUCCEEDED' },
    template: {
      containers: [
        { resources: { limits: { cpu: '4', memory: '16384Mi', 'nvidia.com/gpu': '1' } } },
      ],
      scaling: { minInstanceCount: 0, maxInstanceCount: 3 },
      nodeSelector: { accelerator: 'nvidia-l4' },
      maxInstanceRequestConcurrency: 8,
    },
  }

  const calls = mockFetch([
    { body: { access_token: 'adm_tok_1', expires_in: 3600 } },
    { status: 404, body: {} },
    { body: { name: 'operations/op-1' } },
    {
      body: {
        ...readySvc,
        reconciling: true,
        terminalCondition: { state: 'CONDITION_RECONCILING' },
      },
    },
    { body: readySvc },
    {
      body: {
        services: [
          readySvc,
          { name: 'projects/my-proj/locations/us-central1/services/unmanaged', labels: {} },
        ],
      },
    },
    { body: { services: [] } },
    { body: readySvc },
    { body: {} },
    {
      body: {
        ...readySvc,
        template: { ...readySvc.template, scaling: { minInstanceCount: 1, maxInstanceCount: 5 } },
      },
    },
    { body: readySvc },
    { body: { id_token: 'id_tok_1', expires_in: 3600 } },
    { body: {} },
  ])

  const p = createCloudRun({
    projectId: 'my-proj',
    serviceAccountJson: saJson,
    runtimeServiceAccount: 'runner@proj.iam.gserviceaccount.com',
    apiBaseUrl: 'https://run.test',
    tokenUrl: 'https://oauth.test/token',
    pollIntervalMs: 0,
  })

  const logs = []
  const deployed = await p.deploy(spec, { log: (m) => logs.push(m), timeoutMs: 5000 })
  const listed = await p.list()
  const scaled = await p.scale(fullName, {
    minInstances: 1,
    maxInstances: 5,
    idleTimeoutSeconds: 0,
  })
  const headers = await p.authHeaders(fullName)
  await p.remove(fullName)

  let badRegionErr = ''
  try {
    await p.deploy({ ...spec, region: 'us-west1' })
  } catch (e) {
    badRegionErr = e.message
  }

  console.log(
    JSON.stringify(
      normalize({
        capabilities: p.capabilities,
        jwt,
        runBody,
        fromFailed: fromRunService({
          name: fullName,
          terminalCondition: { state: 'CONDITION_FAILED', message: 'internal detail' },
        }),
        deployed,
        logs,
        listed,
        scaled,
        headers,
        badRegionErr,
        calls: calls.map((c) => ({ method: c.method, url: c.url, hasBody: c.body !== null })),
      }),
    ),
  )
} else if (kind === 'model-hosting-docker') {
  const spec = {
    name: 'whisper-local',
    image: 'ghcr.io/org/whisper:v2',
    port: 8000,
    healthPath: '/health',
    region: 'local',
    accelerator: { kind: 'gpu', minVramGb: 8 },
    scaling: { minInstances: 1, maxInstances: 1, idleTimeoutSeconds: 0 },
    access: 'private',
    serverEnforcesAuth: true,
    cpu: 2,
    memoryMb: 4096,
    env: { DEVICE: 'cuda' },
    secretEnv: { API_KEY: 'secret' },
    command: ['uvicorn', 'app:app'],
  }

  const dockerCalls = []
  const inspectedRunning = {
    Id: 'cid_1',
    Name: '/molecule-model-whisper-local',
    Created: '2026-12-01T00:00:00Z',
    State: { Status: 'running', Running: true },
    Config: {
      Labels: {
        'managed-by': 'molecule-model-hosting',
        'molecule.model-hosting.name': 'whisper-local',
        'molecule.model-hosting.health-path': '/health',
        'molecule.model-hosting.port': '8000',
      },
    },
    HostConfig: { DeviceRequests: [{ Count: 1 }] },
    NetworkSettings: { Ports: { '8000/tcp': [{ HostIp: '127.0.0.1', HostPort: '49152' }] } },
  }
  const inspectedStopped = {
    ...inspectedRunning,
    State: { Status: 'exited', Running: false, Error: '' },
  }
  const transportRoutes = [
    { status: 200, body: '{"status":"Pulling"}\n{"status":"Done"}\n' },
    { status: 404, body: '' },
    { status: 201, body: JSON.stringify({ Id: 'cid_1', Warnings: [] }) },
    { status: 204, body: '' },
    { status: 200, body: JSON.stringify(inspectedRunning) },
    { status: 200, body: JSON.stringify([{ Names: ['/molecule-model-whisper-local'] }]) },
    { status: 200, body: JSON.stringify(inspectedRunning) },
    { status: 204, body: '' },
    { status: 200, body: JSON.stringify(inspectedStopped) },
    { status: 204, body: '' },
  ]
  const transport = async (method, path, body) => {
    dockerCalls.push({ method, path, body: body ?? null })
    const next = transportRoutes.shift()
    if (!next) throw new Error(`Unexpected docker call: ${method} ${path}`)
    return next
  }
  const fetchCalls = mockFetch([{ status: 200, body: 'ok' }])

  const p = createDocker({ publicHost: 'gpu.local', pollIntervalMs: 0, transport })
  const logs = []
  const deployed = await p.deploy(spec, { log: (m) => logs.push(m), timeoutMs: 5000 })
  const listed = await p.list()
  const scaled = await p.scale('molecule-model-whisper-local', {
    minInstances: 0,
    maxInstances: 1,
    idleTimeoutSeconds: 0,
  })
  const headers = await p.authHeaders('molecule-model-whisper-local')
  await p.remove('molecule-model-whisper-local')

  let scaleZeroErr = ''
  try {
    await p.deploy({
      ...spec,
      scaling: { minInstances: 0, maxInstances: 1, idleTimeoutSeconds: 0 },
    })
  } catch (e) {
    scaleZeroErr = e.message
  }

  console.log(
    JSON.stringify(
      normalize({
        capabilities: p.capabilities,
        splitTag: splitImage('localhost:5000/org/img:1.2'),
        splitDefault: splitImage('localhost:5000/org/img'),
        splitDigest: splitImage('ghcr.io/org/img@sha256:abc'),
        createBody: toCreateBody(spec, '127.0.0.1', 1),
        deployed,
        logs,
        listed,
        scaled,
        headers,
        scaleZeroErr,
        dockerCalls,
        fetchUrls: fetchCalls.map((c) => c.url),
      }),
    ),
  )
} else if (kind === 'model-hosting-koyeb') {
  const spec = {
    name: 'rerank-api',
    image: 'ghcr.io/org/rerank:1.0',
    port: 8000,
    healthPath: '/ready',
    region: 'eu',
    accelerator: { kind: 'gpu', minVramGb: 40 },
    scaling: { minInstances: 0, maxInstances: 2, idleTimeoutSeconds: 600, concurrency: 4 },
    access: 'private',
    serverEnforcesAuth: true,
    env: { MODE: 'prod' },
    secretEnv: { TOKEN: 'tok' },
    command: ['serve', '--port', '8000'],
  }
  const def = toDefinition(spec, 'fra', 'large')
  const app = { id: 'app_1', name: 'rerank-api', domains: [{ name: 'rerank-api-org.koyeb.app' }] }
  const svcHealthy = {
    id: 'svc_1',
    name: 'rerank-api',
    app_id: 'app_1',
    created_at: '2026-12-01T00:00:00Z',
    status: 'HEALTHY',
    latest_deployment_id: 'dep_1',
  }

  const calls = mockFetch([
    { body: { apps: [] } },
    { body: { app } },
    { body: { services: [] } },
    { body: { service: { ...svcHealthy, status: 'STARTING' } } },
    { body: { service: svcHealthy } },
    { body: { app } },
    { body: { services: [svcHealthy], has_next: false } },
    { body: { app } },
    { body: { deployment: { definition: def } } },
    { body: { service: svcHealthy } },
    { body: { deployment: { definition: def } } },
    { body: { service: svcHealthy } },
    { body: { app } },
    { body: { deployment: { definition: { ...def, scalings: [{ min: 1, max: 4 }] } } } },
    { body: { service: svcHealthy } },
    { body: {} },
  ])

  const p = createKoyeb({
    apiToken: 'koy_tok',
    apiBaseUrl: 'https://koyeb.test',
    pollIntervalMs: 0,
  })
  const logs = []
  const deployed = await p.deploy(spec, { log: (m) => logs.push(m), timeoutMs: 5000 })
  const listed = await p.list()
  const scaled = await p.scale('svc_1', {
    minInstances: 1,
    maxInstances: 4,
    idleTimeoutSeconds: 300,
  })
  const headers = await p.authHeaders('svc_1')
  await p.remove('svc_1')

  console.log(
    JSON.stringify(
      normalize({
        capabilities: p.capabilities,
        instanceGpu: instanceTypeFor(spec, 'large'),
        statuses: ['HEALTHY', 'PAUSED', 'UNHEALTHY', 'DELETING', 'STARTING'].map(statusOf),
        def,
        deployed,
        logs,
        listed,
        scaled,
        headers,
        calls: calls.map((c) => ({
          method: c.method,
          url: c.url,
          body: c.body ? JSON.parse(c.body) : null,
        })),
      }),
    ),
  )
} else if (kind === 'model-hosting-modal') {
  const spec = {
    name: 'vllm-edge',
    image: 'vllm/vllm-openai:latest',
    port: 8000,
    healthPath: '/health',
    region: 'us',
    accelerator: { kind: 'gpu', minVramGb: 20 },
    scaling: { minInstances: 0, maxInstances: 4, idleTimeoutSeconds: 120, concurrency: 16 },
    access: 'private',
    cpu: 4,
    memoryMb: 16384,
    env: { VLLM_LOGGING_LEVEL: 'INFO' },
    secretEnv: { HF_TOKEN: 'hf_123' },
    command: ['python3', '-m', 'vllm.entrypoints.openai.api_server', '--port', '8000'],
  }

  const pySrc = appSource(spec, { addPython: '3.12', startupTimeoutSeconds: 600 })
  const runCalls = []
  const runRoutes = [
    { code: 0, stdout: 'deployed', stderr: '' },
    {
      code: 0,
      stdout: JSON.stringify([
        {
          app_id: 'ap-1',
          description: 'vllm-edge',
          state: 'deployed',
          created_at: '2026-12-01T00:00:00Z',
        },
        { app_id: 'ap-2', description: 'old', state: 'stopped' },
      ]),
      stderr: '',
    },
    {
      code: 0,
      stdout: JSON.stringify([
        {
          app_id: 'ap-1',
          description: 'vllm-edge',
          state: 'deployed',
          created_at: '2026-12-01T00:00:00Z',
        },
      ]),
      stderr: '',
    },
    { code: 0, stdout: '', stderr: '' },
    { code: 0, stdout: '', stderr: '' },
  ]
  const runner = async (bin, args, opts) => {
    runCalls.push({ bin, args, env: opts.env })
    const next = runRoutes.shift()
    if (!next) throw new Error(`Unexpected modal runner call: ${bin} ${args.join(' ')}`)
    return next
  }
  const fetchCalls = mockFetch([{ status: 200, body: 'ok' }])

  const p = createModal({
    tokenId: 'ak-1',
    tokenSecret: 'as-1',
    workspace: 'acme',
    environment: 'prod',
    environmentSuffix: 'prod',
    proxyTokenId: 'wk-1',
    proxyTokenSecret: 'ws-1',
    addPython: '3.12',
    pollIntervalMs: 1,
    runner,
  })

  const logs = []
  const deployed = await p.deploy(spec, { log: (m) => logs.push(m), timeoutMs: 5000 })
  const listed = await p.list()
  const scaled = await p.scale('vllm-edge', {
    minInstances: 1,
    maxInstances: 6,
    idleTimeoutSeconds: 300,
  })
  const headers = await p.authHeaders('vllm-edge')
  const est = await p.estimate(spec, { requestsPerDay: 1000, busyMsPerRequest: 500 })
  await p.remove('vllm-edge')

  let concErr = ''
  try {
    await p.scale('vllm-edge', {
      minInstances: 1,
      maxInstances: 2,
      idleTimeoutSeconds: 60,
      concurrency: 4,
    })
  } catch (e) {
    concErr = e.message
  }

  console.log(
    JSON.stringify(
      normalize({
        capabilities: p.capabilities,
        pyLiterals: [
          toPython(null),
          toPython(true),
          toPython(false),
          toPython(42),
          toPython('hi'),
          toPython([1, 'a']),
          toPython({}),
        ],
        gpu: gpuFor(spec),
        url: endpointUrl({ workspace: 'acme', environmentSuffix: 'prod' }, 'vllm-edge'),
        fromStopped: fromAppRow({ description: 'x', state: 'stopped' }, { workspace: 'acme' }),
        pySrc,
        deployed,
        logs,
        listed,
        scaled,
        headers,
        est,
        concErr,
        runCalls,
        fetchCalls: fetchCalls.map((c) => ({ method: c.method, url: c.url, headers: c.headers })),
      }),
    ),
  )
} else if (kind === 'model-hosting-runpod') {
  const spec = {
    name: 'flux-gpu',
    image: 'ghcr.io/org/flux:1.0',
    port: 8000,
    healthPath: '/ping',
    region: 'us',
    accelerator: { kind: 'gpu', minVramGb: 24 },
    scaling: { minInstances: 0, maxInstances: 3, idleTimeoutSeconds: 30, concurrency: 2 },
    access: 'private',
    env: { PRECISION: 'fp16' },
    secretEnv: { MODEL_KEY: 'k1' },
    command: ['python', 'serve.py'],
  }

  const epRow = {
    id: 'ep_rp_1',
    name: 'flux-gpu',
    templateId: 'tpl_1',
    workersMin: 0,
    workersMax: 3,
    idleTimeout: 30,
    gpuTypeIds: ['AMPERE_24'],
    dataCenterIds: ['US-TX-3'],
    createdAt: '2026-12-01T00:00:00Z',
    workers: [],
  }

  const calls = mockFetch([
    { body: [] },
    { body: { id: 'tpl_1', name: 'flux-gpu-template' } },
    { body: [] },
    { body: { data: { saveEndpoint: { id: 'ep_rp_1', name: 'flux-gpu' } } } },
    { status: 200, body: 'ok' },
    { body: epRow },
    { body: [epRow] },
    { body: { ...epRow, workersMin: 1, workersMax: 5, idleTimeout: 60, workers: [{}] } },
    { body: epRow },
    { body: { ...epRow, workersMin: 0, workersMax: 0 } },
    { status: 204, body: '' },
    { status: 204, body: '' },
  ])

  const p = createRunPod({
    apiKey: 'rp_key_1',
    restBaseUrl: 'https://rest.runpod.test/v1',
    graphqlUrl: 'https://graphql.runpod.test',
    endpointUrlTemplate: 'https://{id}.runpod.test',
    pollIntervalMs: 0,
  })

  const logs = []
  const deployed = await p.deploy(spec, { log: (m) => logs.push(m), timeoutMs: 5000 })
  const fetched = await p.get('ep_rp_1')
  const listed = await p.list()
  const scaled = await p.scale('ep_rp_1', {
    minInstances: 1,
    maxInstances: 5,
    idleTimeoutSeconds: 60,
    concurrency: 4,
  })
  const headers = await p.authHeaders('ep_rp_1')
  await p.remove('ep_rp_1')

  console.log(
    JSON.stringify(
      normalize({
        capabilities: p.capabilities,
        gqlLit: toGraphQLLiteral({ name: 'a', count: 2, flags: [true, null], type: 'LB' }),
        gpuIds: gpuIdsFor(spec),
        template: toTemplate(spec, 20),
        deployed,
        logs,
        fetched,
        listed,
        scaled,
        headers,
        calls: calls.map((c) => ({
          method: c.method,
          url: c.url,
          body: c.body ? JSON.parse(c.body) : null,
        })),
      }),
    ),
  )
}
