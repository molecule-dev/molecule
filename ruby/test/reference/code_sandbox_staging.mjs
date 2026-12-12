import { once } from 'node:events'
import { createServer } from 'node:http'

import {
  createProvider as createDocker,
  resolvePublishPorts,
} from '@molecule/api-code-sandbox-docker'
import { classifyEgressProbe, createProvider as createE2B } from '@molecule/api-code-sandbox-e2b'
import {
  buildScript,
  FlyApiClient,
  parseEgressAllowedPorts,
  parseEgressProbeTargets,
  parseSandboxId,
  toExecResult,
  toSandboxId,
} from '@molecule/api-code-sandbox-flyio'
import {
  createProvider as createSprites,
  ensureService,
  renderPlatformEnv,
  spriteNameFor,
} from '@molecule/api-code-sandbox-flyio-sprites'
import {
  containerStatus,
  fallbackPort,
  generateApiDeploymentArtifacts,
  generateAppDockerfile,
  generateComposeFile,
  generateNginxConf,
  isComposeVersionSufficient,
  isContainerHealthy,
  parseComposeVersion,
} from '@molecule/api-staging-docker-compose'

async function failure(operation, project = (error) => error.message) {
  try {
    await operation()
  } catch (error) {
    return project(error)
  }
  throw new Error('Expected the published operation to reject')
}

function frame(stream, line) {
  const data = Buffer.from(line)
  const header = Buffer.alloc(8)
  header[0] = stream
  header.writeUInt32BE(data.length, 4)
  return Buffer.concat([header, data])
}

async function docker() {
  const calls = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks).toString()
    calls.push([req.method, req.url, body ? JSON.parse(body) : null])
    const responses = {
      '/v1.44/containers/abc123/json': {
        Id: 'abc123',
        Config: { Labels: {} },
        State: { Running: true },
      },
      '/v1.44/containers/abc123/exec': { Id: 'exec1' },
      '/v1.44/exec/exec1/start': Buffer.concat([
        frame(1, 'one\n'),
        frame(2, 'warn\n'),
        frame(1, 'two\n'),
      ]),
      '/v1.44/exec/exec1/json': { Running: false, ExitCode: 7 },
    }
    const payload = responses[req.url]
    res.statusCode = payload ? 200 : 404
    res.end(Buffer.isBuffer(payload) ? payload : JSON.stringify(payload ?? { message: 'gone' }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const provider = createDocker({ host: '127.0.0.1', port: server.address().port })
    const sandbox = await provider.get('abc123')
    return {
      sandbox: [sandbox.id, sandbox.status, sandbox.previewUrl],
      exec: await sandbox.exec("printf 'hello'", {
        cwd: '/workspace/examples',
        timeout: 1250,
        env: { DEMO: '1' },
      }),
      missing: await provider.get('abc124'),
      invalidId: await provider.get('invalid/id'),
      ports: [resolvePublishPorts(), resolvePublishPorts([3000, 8080, 3000])],
      invalidPort: await failure(() => resolvePublishPorts([65536])),
      calls,
    }
  } finally {
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
  }
}

async function e2b() {
  const calls = []
  const provider = createE2B(
    { templateId: 'fixture', defaultTimeoutMs: 42_000, defaultPreviewPort: 8080 },
    {
      async create(template, options) {
        calls.push(['create', template, options])
        return {
          sandboxId: 'sandbox-1',
          getHost: (port) => `${port}-sandbox-1.example.test`,
          commands: {
            async run(command, options) {
              calls.push(['run', command, options])
              return {
                wait: async () => ({ stdout: 'partial\n', stderr: 'failed\n', exitCode: 5 }),
              }
            },
          },
        }
      },
    },
  )
  const sandbox = await provider.create({
    projectId: 'project',
    labels: { tier: 'demo' },
    env: { MODE: 'fixture' },
    volumeName: 'data',
    volumeMountPath: '/workspace/data',
  })
  return {
    sandbox: [sandbox.id, sandbox.previewUrl, sandbox.getPreviewUrl(3000)],
    exec: await sandbox.exec('echo fixture', {
      cwd: '/workspace',
      timeout: 900,
      env: { MODE: 'exec' },
    }),
    invalidMount: await failure(() =>
      provider.create({ projectId: 'project', volumeName: 'data' }),
    ),
    egress: [
      { allowed: '200', deniedHost: '000', deniedIp: '' },
      { allowed: '000', deniedHost: '403', deniedIp: '000' },
      { allowed: '000', deniedHost: '000', deniedIp: '000' },
      { allowed: '200', deniedHost: 'unreadable', deniedIp: '000' },
    ].map(classifyEgressProbe),
    calls,
  }
}

async function flyio() {
  process.env.FLY_API_MIN_REQUEST_GAP_MS = '0'
  const requests = []
  const waits = []
  const replies = [
    new Response('retry', { status: 429, headers: { 'Retry-After': '1' } }),
    Response.json({ id: 'm1' }),
    new Response('missing', { status: 404 }),
    new Response('invalid json'),
  ]
  const client = new FlyApiClient({
    token: () => 'fixture-token',
    baseUrl: 'https://machines.example.test/v1',
    sleep: async (ms) => waits.push(ms),
    fetchImpl: async (url, opts) => {
      requests.push([
        url,
        opts.method,
        new Headers(opts.headers).get('authorization'),
        opts.body ?? null,
      ])
      if (!replies.length) throw new Error('Unexpected Fly API request')
      return replies.shift()
    },
  })
  const id = toSandboxId('app-one', 'm1')
  return {
    id: parseSandboxId(id),
    created: await client.request('/apps/app-one/machines', {
      method: 'POST',
      body: { region: 'iad' },
      attempts: 2,
    }),
    missing: await client.request('/apps/app-one/machines/missing', { nullOn: [404] }),
    invalidJson: await failure(
      () => client.request('/apps/app-one', { requireJson: true }),
      (err) => err.status,
    ),
    script: buildScript('echo fixture', { env: { LABEL: "Ada's sandbox" } }, '/workspace/demo'),
    exec: [toExecResult({ stdout: 'hello', stderr: '', exit_code: 3 }), toExecResult({})],
    probes: parseEgressProbeTargets('192.0.2.1:443, [2001:db8::1]:80, bad:443, 192.0.2.2:0'),
    ports: parseEgressAllowedPorts('443,udp:53, TCP:443'),
    invalidPolicy: await failure(() => parseEgressAllowedPorts('udp:65536')),
    requests,
    waits,
  }
}

async function sprites() {
  const calls = []
  const provider = createSprites(
    { token: 'fixture-token', namePrefix: 'demo-' },
    {
      async listSprites({ prefix, maxResults, continuationToken }) {
        calls.push(['list', prefix, maxResults, continuationToken ?? null])
        return continuationToken
          ? { sprites: [{ name: 'demo-second', status: 'warm' }], hasMore: false }
          : {
              sprites: [{ name: 'demo-first', status: 'running' }],
              hasMore: true,
              nextContinuationToken: 'next',
            }
      },
      sprite: (name) => ({ name, url: `https://${name}.example.test` }),
    },
  )
  let definition = { cmd: 'old', args: [] }
  const service = {
    async getService(name) {
      calls.push(['get', name])
      return definition
    },
    async stopService(name) {
      calls.push(['stop', name])
    },
    async deleteService(name) {
      calls.push(['delete', name])
    },
    async createService(name, spec) {
      calls.push(['create', name, spec])
      definition = spec
      return (async function* () {
        calls.push(['drain'])
        yield { message: 'started' }
      })()
    },
  }
  const listed = (await provider.list()).map(({ id, status, previewUrl }) => [
    id,
    status,
    previewUrl,
  ])
  const spec = { name: 'web', cmd: 'node', args: ['server.js'], dir: '/workspace', httpPort: 8080 }
  await ensureService(service, spec)
  await ensureService(service, spec)
  return {
    name: spriteNameFor('demo-', ' An Example/Project '),
    invalidName: await failure(() => spriteNameFor('demo-', '!!!')),
    env: renderPlatformEnv({ SIMPLE: 'value', QUOTED: "Ada's $HOME" }),
    listed,
    calls,
  }
}

function staging() {
  const version = parseComposeVersion('Docker Compose version v2.24.6-desktop.1')
  return {
    compose: generateComposeFile(
      { slug: 'review', branch: 'feature/review', createdAt: '2026-01-02T03:04:05.000Z' },
      { apiPort: 4100, appPort: 5200, dbPort: 5500, dockerfilePath: './stage' },
    ),
    api: generateApiDeploymentArtifacts({ buildCommand: ['npm', 'run', 'compile'], port: 4100 }),
    app: generateAppDockerfile({ VITE_API_URL: 'https://api.example.test' }),
    nginx: generateNginxConf(),
    version: [version, isComposeVersionSufficient(version), parseComposeVersion('not compose')],
    ports: [fallbackPort(4001, 'review'), fallbackPort(5433, 'review')],
    health: [
      { State: 'running', Health: 'healthy' },
      { State: 'running', Health: 'starting' },
      { State: 'exited', Health: '' },
      {},
    ].map((row) => [isContainerHealthy(row), containerStatus(row)]),
  }
}

console.log(
  JSON.stringify({
    docker: await docker(),
    e2b: await e2b(),
    flyio: await flyio(),
    sprites: await sprites(),
    staging: staging(),
  }),
)
