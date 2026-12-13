import { generateKeyPairSync } from 'node:crypto'
import * as cloudRun from '@molecule/api-model-hosting-cloud-run'
import * as docker from '@molecule/api-model-hosting-docker'
import * as koyeb from '@molecule/api-model-hosting-koyeb'
import * as modal from '@molecule/api-model-hosting-modal'
import * as runpod from '@molecule/api-model-hosting-runpod'

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
})
const saKey = {
  client_email: 'svc@demo.iam.gserviceaccount.com',
  private_key: privateKey,
  private_key_id: 'kid-1',
}
const saJson = JSON.stringify(saKey)

const capture = async (fn) => {
  try {
    return { ok: await fn() }
  } catch (e) {
    return { error: e.message, status: e.status ?? null, code: e.code ?? null }
  }
}

const cpuSpec = {
  name: 'laya',
  image: 'ghcr.io/acme/laya:1.0.0',
  port: 8000,
  healthPath: '/health',
  command: ['python', '-m', 'serve', '--port', '8000'],
  env: { MODEL_ID: 'laya-v1' },
  secretEnv: { API_KEY: 'top-secret' },
  accelerator: { kind: 'cpu' },
  cpu: 2,
  memoryMb: 2048,
  region: 'us',
  scaling: { minInstances: 0, maxInstances: 3, idleTimeoutSeconds: 600, concurrency: 4 },
  access: 'private',
  serverEnforcesAuth: true,
}

const gpuSpec = {
  ...cpuSpec,
  name: 'qwen-gpu',
  accelerator: { kind: 'gpu', minVramGb: 24 },
  region: 'eu',
  scaling: { minInstances: 1, maxInstances: 2, idleTimeoutSeconds: 300 },
  access: 'public',
}

// --- 1. Cloud Run ---
const crCalls = []
const crState = { services: new Map() }
globalThis.fetch = async (url, opts = {}) => {
  const method = opts.method || 'GET'
  const body = opts.body ? String(opts.body) : null
  crCalls.push({ method, url: String(url), body })
  if (String(url).includes('/token')) {
    if (body?.includes('assertion=')) {
      return Response.json(
        crCalls.length === 1
          ? { access_token: 'acc-1', expires_in: 3600 }
          : { id_token: 'id-tok-1', expires_in: 3600 },
      )
    }
  }
  const u = new URL(String(url))
  const path = u.pathname.replace(/^\/v2\//, '')
  if (method === 'GET' && path.endsWith('/services')) {
    const loc = path.split('/')[3]
    const list = [...crState.services.values()].filter((s) => s.name.includes(`/locations/${loc}/`))
    return Response.json({ services: list })
  }
  if (method === 'GET') {
    const svc = crState.services.get(path)
    return svc ? Response.json(svc) : new Response('{}', { status: 404 })
  }
  if (method === 'POST') {
    const sid = u.searchParams.get('serviceId')
    const full = `${path}/${sid}`
    const parsed = JSON.parse(body)
    crState.services.set(full, {
      ...parsed,
      name: full,
      uri: `https://${sid}.run.app`,
      createTime: '2026-01-01T00:00:00Z',
      reconciling: false,
      terminalCondition: { state: 'CONDITION_SUCCEEDED' },
    })
    return Response.json({ name: 'op/1' })
  }
  if (method === 'PATCH') {
    const parsed = JSON.parse(body)
    const prev = crState.services.get(path) || {}
    crState.services.set(path, { ...prev, ...parsed, name: path })
    return Response.json({ name: 'op/2' })
  }
  if (method === 'DELETE') {
    crState.services.delete(path)
    return Response.json({ name: 'op/3' })
  }
  return new Response('{}', { status: 500 })
}

const crProv = cloudRun.createProvider({
  projectId: 'proj-1',
  serviceAccountJson: saJson,
  runtimeServiceAccount: 'run@proj-1.iam.gserviceaccount.com',
  apiBaseUrl: 'https://run.test',
  tokenUrl: 'https://oauth.test/token',
  pollIntervalMs: 0,
})
const crDeployed = await crProv.deploy(cpuSpec)
const crAuthPrivate = await crProv.authHeaders(crDeployed.id)
const crListed = await crProv.list()
const crScaled = await crProv.scale(crDeployed.id, {
  minInstances: 1,
  maxInstances: 5,
  idleTimeoutSeconds: 0,
  concurrency: 8,
})
const crPublic = await crProv.deploy(gpuSpec)
const crAuthPublic = await crProv.authHeaders(crPublic.id)
await crProv.remove(crDeployed.id)
const crAfterRemove = await crProv.get(crDeployed.id)

const crOut = {
  capabilities: cloudRun.CLOUD_RUN_CAPABILITIES,
  keyErrors: [
    await capture(() => cloudRun.parseServiceAccountKey('')),
    await capture(() => cloudRun.parseServiceAccountKey('{bad')),
    await capture(() => cloudRun.parseServiceAccountKey('{"client_email":"a"}')),
  ],
  jwt: cloudRun.signServiceAccountJwt(
    saKey,
    { scope: 's' },
    'https://oauth.test/token',
    1700000000,
  ),
  toServiceCpu: cloudRun.toRunService(cpuSpec, 'run@proj-1.iam.gserviceaccount.com'),
  toServiceGpu: cloudRun.toRunService(gpuSpec),
  fromFailed: cloudRun.fromRunService({
    name: 'projects/p/locations/us-central1/services/bad',
    terminalCondition: { state: 'CONDITION_FAILED', message: 'boom' },
  }),
  badGpuRegion: await capture(() => crProv.deploy({ ...gpuSpec, region: 'us-west99' })),
  deployed: crDeployed,
  authPrivate: crAuthPrivate,
  listed: crListed,
  scaled: crScaled,
  publicEp: crPublic,
  authPublic: crAuthPublic,
  afterRemove: crAfterRemove,
}

// --- 2. Docker ---
const dockerCalls = []
const dockerContainers = new Map()
const dockerTransport = async (method, path, body) => {
  dockerCalls.push({ method, path, body: body ?? null })
  if (method === 'POST' && path.startsWith('/images/create')) {
    if (path.includes('bad-pull')) {
      return { status: 200, body: '{"status":"pulling"}\n{"error":"not found"}\n' }
    }
    return { status: 200, body: '{"status":"ok"}\n' }
  }
  if (method === 'DELETE' && path.startsWith('/containers/')) {
    const id = path.slice('/containers/'.length).split('?')[0]
    const existed = dockerContainers.delete(id)
    return existed ? { status: 204, body: '' } : { status: 404, body: '' }
  }
  if (method === 'POST' && path.startsWith('/containers/create')) {
    const name = new URL(`http://x${path}`).searchParams.get('name')
    dockerContainers.set(name, {
      Id: `cid-${name}`,
      Name: `/${name}`,
      Created: '2026-01-01T00:00:00Z',
      Config: { Labels: body.Labels, Image: body.Image },
      HostConfig: body.HostConfig,
      State: { Status: 'created', Running: false },
      NetworkSettings: {
        Ports: { [`${body.Labels['molecule.model-hosting.port']}/tcp`]: [{ HostPort: '49152' }] },
      },
    })
    return { status: 201, body: JSON.stringify({ Id: `cid-${name}` }) }
  }
  if (method === 'POST' && path.endsWith('/start')) {
    const id = path.split('/')[2]
    const c = dockerContainers.get(id)
    if (!c) return { status: 404, body: '' }
    c.State = { Status: 'running', Running: true }
    return { status: 204, body: '' }
  }
  if (method === 'POST' && path.endsWith('/stop')) {
    const id = path.split('/')[2]
    const c = dockerContainers.get(id)
    if (!c) return { status: 404, body: '' }
    c.State = { Status: 'exited', Running: false }
    return { status: 204, body: '' }
  }
  if (method === 'GET' && path.startsWith('/containers/json')) {
    const rows = [...dockerContainers.values()].map((c) => ({ Names: [c.Name] }))
    return { status: 200, body: JSON.stringify(rows) }
  }
  if (method === 'GET' && path.endsWith('/json')) {
    const id = path.split('/')[2]
    const c = dockerContainers.get(id)
    return c ? { status: 200, body: JSON.stringify(c) } : { status: 404, body: '' }
  }
  return { status: 404, body: '' }
}

globalThis.fetch = async () => new Response('ok', { status: 200 })
const dockerSpec = {
  ...cpuSpec,
  region: 'local',
  scaling: { minInstances: 1, maxInstances: 1, idleTimeoutSeconds: 0 },
}
const dockerProv = docker.createProvider({
  publicHost: 'models.local',
  bindAddress: '0.0.0.0',
  gpus: 'all',
  transport: dockerTransport,
  pollIntervalMs: 0,
})
const dkDeployed = await dockerProv.deploy(dockerSpec)
const dkListed = await dockerProv.list()
const dkStopped = await dockerProv.scale(dkDeployed.id, {
  minInstances: 0,
  maxInstances: 1,
  idleTimeoutSeconds: 0,
})
const dkAuth = await dockerProv.authHeaders(dkDeployed.id)
await dockerProv.remove(dkDeployed.id)
const dkAfter = await dockerProv.get(dkDeployed.id)
const dkPullErr = await capture(() => dockerProv.deploy({ ...dockerSpec, image: 'bad-pull:1' }))

const dockerOut = {
  capabilities: docker.DOCKER_CAPABILITIES,
  splits: [
    docker.splitImage('nginx'),
    docker.splitImage('ghcr.io/acme/laya:1.2'),
    docker.splitImage('localhost:5000/repo/img:v2'),
    docker.splitImage('ghcr.io/acme/laya@sha256:abc'),
  ],
  createBodyCpu: docker.toCreateBody(dockerSpec, '127.0.0.1', 1),
  createBodyGpu: docker.toCreateBody(gpuSpec, '0.0.0.0', -1),
  deployed: dkDeployed,
  listed: dkListed,
  stopped: dkStopped,
  auth: dkAuth,
  after: dkAfter,
  pullErr: dkPullErr,
  calls: dockerCalls,
}

// --- 3. Koyeb ---
const kyApps = new Map()
const kyServices = new Map()
const kyDefs = new Map()
globalThis.fetch = async (url, opts = {}) => {
  const method = opts.method || 'GET'
  const body = opts.body ? JSON.parse(String(opts.body)) : null
  const u = new URL(String(url))
  if (method === 'GET' && u.pathname === '/v1/apps') {
    const name = u.searchParams.get('name')
    const apps = [...kyApps.values()].filter((a) => !name || a.name === name)
    return Response.json({ apps })
  }
  if (method === 'POST' && u.pathname === '/v1/apps') {
    const app = {
      id: `app-${kyApps.size + 1}`,
      name: body.name,
      domains: [{ name: `${body.name}.koyeb.app` }],
    }
    kyApps.set(app.id, app)
    return Response.json({ app })
  }
  if (method === 'GET' && u.pathname.startsWith('/v1/apps/')) {
    const app = kyApps.get(u.pathname.split('/').pop())
    return app ? Response.json({ app }) : new Response('{}', { status: 404 })
  }
  if (method === 'DELETE' && u.pathname.startsWith('/v1/apps/')) {
    const id = u.pathname.split('/').pop()
    kyApps.delete(id)
    for (const [sid, s] of kyServices) if (s.app_id === id) kyServices.delete(sid)
    return Response.json({})
  }
  if (method === 'GET' && u.pathname === '/v1/services') {
    const appId = u.searchParams.get('app_id')
    const name = u.searchParams.get('name')
    const services = [...kyServices.values()].filter(
      (s) => (!appId || s.app_id === appId) && (!name || s.name === name),
    )
    return Response.json({ services, has_next: false })
  }
  if (method === 'POST' && u.pathname === '/v1/services') {
    const depId = `dep-${kyDefs.size + 1}`
    kyDefs.set(depId, body.definition)
    const service = {
      id: `svc-${kyServices.size + 1}`,
      name: body.definition.name,
      app_id: body.app_id,
      status: 'HEALTHY',
      created_at: '2026-01-01T00:00:00Z',
      latest_deployment_id: depId,
    }
    kyServices.set(service.id, service)
    return Response.json({ service })
  }
  if (method === 'PUT' && u.pathname.startsWith('/v1/services/')) {
    const id = u.pathname.split('/').pop()
    const depId = `dep-${kyDefs.size + 1}`
    kyDefs.set(depId, body.definition)
    const service = { ...kyServices.get(id), latest_deployment_id: depId }
    kyServices.set(id, service)
    return Response.json({ service })
  }
  if (method === 'GET' && u.pathname.startsWith('/v1/services/')) {
    const service = kyServices.get(u.pathname.split('/').pop())
    return service ? Response.json({ service }) : new Response('{}', { status: 404 })
  }
  if (method === 'GET' && u.pathname.startsWith('/v1/deployments/')) {
    const def = kyDefs.get(u.pathname.split('/').pop())
    return def
      ? Response.json({ deployment: { definition: def } })
      : new Response('{}', { status: 404 })
  }
  return Response.json({ code: 'not_found' }, { status: 404 })
}

const kyProv = koyeb.createProvider({
  apiToken: 'ky-tok',
  apiBaseUrl: 'https://koyeb.test',
  pollIntervalMs: 0,
})
const kyDeployed = await kyProv.deploy(cpuSpec)
const kyGot = await kyProv.get(kyDeployed.id)
const kyListed = await kyProv.list()
const kyScaled = await kyProv.scale(kyDeployed.id, {
  minInstances: 0,
  maxInstances: 4,
  idleTimeoutSeconds: 900,
  concurrency: 6,
})
const kyAuth = await kyProv.authHeaders(kyDeployed.id)
await kyProv.remove(kyDeployed.id)
const kyAfter = await kyProv.get(kyDeployed.id)

const koyebOut = {
  capabilities: koyeb.KOYEB_CAPABILITIES,
  instanceTypes: [
    koyeb.instanceTypeFor(cpuSpec, 'large'),
    koyeb.instanceTypeFor(gpuSpec, 'large'),
    await capture(() =>
      koyeb.instanceTypeFor({ ...gpuSpec, accelerator: { kind: 'gpu', minVramGb: 500 } }, 'large'),
    ),
  ],
  definition: koyeb.toDefinition(cpuSpec, 'was', 'large'),
  statuses: ['HEALTHY', 'PAUSED', 'UNHEALTHY', 'DELETING', 'DELETED', 'STARTING'].map(
    koyeb.statusOf,
  ),
  deployed: kyDeployed,
  got: kyGot,
  listed: kyListed,
  scaled: kyScaled,
  auth: kyAuth,
  after: kyAfter,
}

// --- 4. Modal ---
const modalCalls = []
const modalApps = new Map()
const modalRunner = async (bin, args, opts) => {
  modalCalls.push({ bin, args, env: opts.env })
  if (args[0] === 'deploy') {
    modalApps.set('laya', {
      app_id: 'ap-1',
      description: 'laya',
      state: 'deployed',
      created_at: '2026-01-01T00:00:00Z',
    })
    return { code: 0, stdout: 'deployed', stderr: '' }
  }
  if (args[0] === 'app' && args[1] === 'list') {
    return { code: 0, stdout: JSON.stringify([...modalApps.values()]), stderr: '' }
  }
  if (args[0] === 'app' && args[1] === 'stop') {
    modalApps.delete(args[4])
    return { code: 0, stdout: '', stderr: '' }
  }
  return { code: 0, stdout: '', stderr: '' }
}
globalThis.fetch = async () => new Response('ok', { status: 200 })
const modalProv = modal.createProvider({
  tokenId: 'ak-1',
  tokenSecret: 'as-1',
  workspace: 'acme',
  environmentSuffix: 'dev',
  proxyTokenId: 'epk-1',
  proxyTokenSecret: 'eps-1',
  addPython: '3.12',
  runner: modalRunner,
  pollIntervalMs: 1,
})
const mdDeployed = await modalProv.deploy(cpuSpec)
const mdAuth = await modalProv.authHeaders(mdDeployed.id)
const mdGot = await modalProv.get(mdDeployed.id)
const mdListed = await modalProv.list()
const mdScaled = await modalProv.scale(mdDeployed.id, {
  minInstances: 1,
  maxInstances: 4,
  idleTimeoutSeconds: 120,
})
const mdScaleConcErr = await capture(() =>
  modalProv.scale(mdDeployed.id, {
    minInstances: 0,
    maxInstances: 2,
    idleTimeoutSeconds: 60,
    concurrency: 2,
  }),
)
const mdEstCpu = await modalProv.estimate(cpuSpec, { requestsPerDay: 1000, busyMsPerRequest: 250 })
const mdEstGpu = await modalProv.estimate(gpuSpec, { requestsPerDay: 1000, busyMsPerRequest: 250 })
const mdEstErr = await capture(() =>
  modalProv.estimate(
    { ...gpuSpec, accelerator: { kind: 'gpu', minVramGb: 80, model: 'H100' } },
    { requestsPerDay: 10, busyMsPerRequest: 100 },
  ),
)
await modalProv.remove(mdDeployed.id)
const mdAfter = await modalProv.get(mdDeployed.id)

const modalOut = {
  capabilities: modal.MODAL_CAPABILITIES,
  appSourceCpu: modal.appSource(cpuSpec, { addPython: '3.12', startupTimeoutSeconds: 600 }),
  appSourceGpu: modal.appSource(gpuSpec, { startupTimeoutSeconds: 300 }),
  pyLiterals: [null, true, false, 42, 'hi', [1, 'a'], { k: true }].map(modal.toPython),
  urls: [
    modal.endpointUrl({ workspace: 'acme' }, 'laya'),
    modal.endpointUrl({ workspace: 'acme', environmentSuffix: 'dev' }, 'laya'),
    await capture(() => modal.endpointUrl({ workspace: 'bad_ws' }, 'laya')),
  ],
  noCmdErr: await capture(() =>
    modal.appSource({ ...cpuSpec, command: [] }, { startupTimeoutSeconds: 600 }),
  ),
  deployed: mdDeployed,
  auth: mdAuth,
  got: mdGot,
  listed: mdListed,
  scaled: mdScaled,
  scaleConcErr: mdScaleConcErr,
  estCpu: mdEstCpu,
  estGpu: mdEstGpu,
  estErr: mdEstErr,
  after: mdAfter,
  calls: modalCalls,
}

// --- 5. RunPod ---
const rpTemplates = new Map()
const rpEndpoints = new Map()
globalThis.fetch = async (url, opts = {}) => {
  const method = opts.method || 'GET'
  const u = new URL(String(url))
  const body = opts.body ? JSON.parse(String(opts.body)) : null
  if (u.hostname.endsWith('.ep.runpod.test')) return new Response('ok', { status: 200 })
  if (u.pathname === '/graphql') {
    const id = `rp-${rpEndpoints.size + 1}`
    const nameMatch = body.query.match(/name:\s*"([^"]+)"/)
    const tplMatch = body.query.match(/templateId:\s*"([^"]+)"/)
    const ep = {
      id,
      name: nameMatch[1],
      templateId: tplMatch[1],
      workersMin: 1,
      workersMax: 2,
      idleTimeout: 300,
      gpuTypeIds: ['AMPERE_24'],
      dataCenterIds: ['CZ', 'FR'],
      createdAt: '2026-01-01T00:00:00Z',
      workers: [{ id: 'w1' }],
    }
    rpEndpoints.set(id, ep)
    return Response.json({ data: { saveEndpoint: { id, name: ep.name } } })
  }
  if (u.pathname === '/v1/templates' && method === 'GET')
    return Response.json([...rpTemplates.values()])
  if (u.pathname === '/v1/templates' && method === 'POST') {
    const tpl = { id: `tpl-${rpTemplates.size + 1}`, name: body.name }
    rpTemplates.set(tpl.id, tpl)
    return Response.json(tpl)
  }
  if (u.pathname.startsWith('/v1/templates/') && method === 'PATCH') return Response.json({})
  if (u.pathname.startsWith('/v1/templates/') && method === 'DELETE') {
    rpTemplates.delete(u.pathname.split('/').pop())
    return new Response(null, { status: 204 })
  }
  if (u.pathname === '/v1/endpoints' && method === 'GET')
    return Response.json([...rpEndpoints.values()])
  if (u.pathname.startsWith('/v1/endpoints/') && method === 'GET') {
    const ep = rpEndpoints.get(u.pathname.split('/').pop())
    return ep ? Response.json(ep) : new Response('', { status: 404 })
  }
  if (u.pathname.startsWith('/v1/endpoints/') && method === 'PATCH') {
    const id = u.pathname.split('/').pop()
    const ep = rpEndpoints.get(id)
    if (!ep) return new Response('', { status: 404 })
    Object.assign(ep, body)
    return Response.json(ep)
  }
  if (u.pathname.startsWith('/v1/endpoints/') && method === 'DELETE') {
    rpEndpoints.delete(u.pathname.split('/').pop())
    return new Response(null, { status: 204 })
  }
  return new Response('', { status: 404 })
}

const rpProv = runpod.createProvider({
  apiKey: 'rpa-1',
  restBaseUrl: 'https://rest.runpod.test/v1',
  graphqlUrl: 'https://api.runpod.test/graphql',
  endpointUrlTemplate: 'https://{id}.ep.runpod.test',
  pollIntervalMs: 0,
})
const rpDeployed = await rpProv.deploy(gpuSpec)
const rpGot = await rpProv.get(rpDeployed.id)
const rpListed = await rpProv.list()
const rpScaled = await rpProv.scale(rpDeployed.id, {
  minInstances: 0,
  maxInstances: 4,
  idleTimeoutSeconds: 9999,
  concurrency: 3,
})
const rpAuth = await rpProv.authHeaders(rpDeployed.id)
await rpProv.remove(rpDeployed.id)
const rpAfter = await rpProv.get(rpDeployed.id)

const runpodOut = {
  capabilities: runpod.RUNPOD_CAPABILITIES,
  graphqlLiteral: runpod.toGraphQLLiteral({ name: 'a', count: 2, tags: ['x', null] }),
  badGraphqlKey: await capture(() => runpod.toGraphQLLiteral({ 'bad-key': 1 })),
  gpuIds: [
    runpod.gpuIdsFor(gpuSpec),
    runpod.gpuIdsFor({ ...gpuSpec, accelerator: { kind: 'gpu', minVramGb: 16 } }),
    await capture(() => runpod.gpuIdsFor(cpuSpec)),
    await capture(() =>
      runpod.gpuIdsFor({ ...gpuSpec, accelerator: { kind: 'gpu', minVramGb: 999 } }),
    ),
  ],
  template: runpod.toTemplate(gpuSpec, 20),
  deployed: rpDeployed,
  got: rpGot,
  listed: rpListed,
  scaled: rpScaled,
  auth: rpAuth,
  after: rpAfter,
}

console.log(
  JSON.stringify({
    saKey,
    saJson,
    cpuSpec,
    gpuSpec,
    dockerSpec,
    cloudRun: crOut,
    docker: dockerOut,
    koyeb: koyebOut,
    modal: modalOut,
    runpod: runpodOut,
  }),
)
