import http from 'node:http'

import * as dockerPkg from './node_modules/@molecule/api-code-sandbox-docker/dist/index.js'
import * as e2bPkg from './node_modules/@molecule/api-code-sandbox-e2b/dist/index.js'
import * as flyioPkg from './node_modules/@molecule/api-code-sandbox-flyio/dist/index.js'
import * as spritesPkg from './node_modules/@molecule/api-code-sandbox-flyio-sprites/dist/index.js'
import { bond } from './node_modules/@molecule/api-bond/dist/index.js'

// Keep stdout clean for JSON output.
bond('logger', {
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
})

function encodeDockerMuxFrame(streamType, text) {
  const payload = Buffer.from(text, 'utf8')
  const header = Buffer.alloc(8)
  header[0] = streamType
  header.writeUInt32BE(payload.length, 4)
  return Buffer.concat([header, payload])
}

async function runDocker(input) {
  const recorded = []
  const execResults = new Map()
  let execCounter = 0
  let checkpointCalls = 0
  let commitCalls = 0
  const templates = new Map()

  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks)
      const bodyStr = rawBody.toString('utf8')
      let bodyJson = null
      try {
        if (bodyStr && req.headers['content-type']?.includes('json')) {
          bodyJson = JSON.parse(bodyStr)
        }
      } catch {
        // non-json
      }
      const url = new URL(req.url, 'http://127.0.0.1')
      const apiPath = url.pathname.replace(/^\/v1\.44/, '') + url.search
      recorded.push({ method: req.method, path: apiPath, body: bodyJson })

      const sendJson = (status, data) => {
        res.statusCode = status
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify(data))
      }

      if (req.method === 'POST' && apiPath === '/networks/create') {
        return sendJson(201, { Id: 'net-1' })
      }
      if (req.method === 'POST' && apiPath === '/containers/create') {
        return sendJson(201, { Id: 'abc123def4567890' })
      }
      if (req.method === 'POST' && apiPath.startsWith('/containers/create?name=mol-capture-')) {
        return sendJson(201, { Id: 'capture-container-1' })
      }
      if (
        req.method === 'POST' &&
        (apiPath === '/containers/abc123def4567890/start' ||
          apiPath === '/containers/capture-container-1/start')
      ) {
        res.statusCode = 204
        return res.end()
      }
      if (
        req.method === 'POST' &&
        apiPath.startsWith('/containers/abc123def4567890/start?checkpoint=')
      ) {
        res.statusCode = 204
        return res.end()
      }
      if (req.method === 'POST' && apiPath === '/containers/abc123def4567890/stop') {
        res.statusCode = 204
        return res.end()
      }
      if (req.method === 'POST' && apiPath === '/containers/abc123def4567890/checkpoints') {
        checkpointCalls++
        if (checkpointCalls === 1) {
          res.statusCode = 201
          return res.end()
        }
        return sendJson(501, { message: 'checkpoint not implemented' })
      }
      if (
        req.method === 'DELETE' &&
        apiPath.startsWith('/containers/abc123def4567890/checkpoints/')
      ) {
        res.statusCode = 204
        return res.end()
      }
      if (req.method === 'GET' && apiPath === '/containers/abc123def4567890/json') {
        return sendJson(200, {
          Id: 'abc123def4567890',
          Created: '2026-10-01T10:00:00Z',
          Image: 'sha256:img1',
          State: { Running: true, StartedAt: '0001-01-01T00:00:00Z' },
          Config: {
            Image: 'node:22-slim',
            Labels: {
              'molecule-sandbox.projectId': input.projectId,
              'molecule-sandbox.managed': 'true',
              'molecule-sandbox.volumeName': 'vol-proj-1',
            },
          },
          Mounts: [{ Type: 'volume', Name: 'vol-proj-1' }],
          NetworkSettings: {
            Ports: {
              '5173/tcp': [{ HostIp: '0.0.0.0', HostPort: '49152' }],
              '4000/tcp': [{ HostIp: '127.0.0.1', HostPort: '49153' }],
            },
          },
        })
      }
      if (req.method === 'GET' && apiPath === '/containers/missing123/json') {
        return sendJson(404, { message: 'No such container' })
      }
      if (req.method === 'GET' && apiPath.startsWith('/containers/json?all=true')) {
        return sendJson(200, [
          {
            Id: 'abc123def4567890',
            State: 'running',
            Image: 'molecule-sandbox-template:tpl-in-use',
            ImageID: 'sha256:tplinuse',
            Labels: {
              'molecule-sandbox.projectId': input.projectId,
              'molecule-sandbox.managed': 'true',
            },
          },
        ])
      }
      if (req.method === 'POST' && apiPath === '/containers/abc123def4567890/exec') {
        execCounter++
        const id = `exec-${execCounter}`
        const cmd = bodyJson?.Cmd?.[2] ?? ''
        if (cmd.startsWith('ls -la')) {
          execResults.set(id, {
            stdout: [
              'total 12',
              'drwxr-xr-x 2 node node 4096 1700000000 .',
              'drwxr-xr-x 2 node node 4096 1700000000 ..',
              'drwxr-xr-x 2 node node 4096 1700000000 src',
              '-rw-r--r-- 1 node node 42 1700000000 index.ts',
              'lrwxrwxrwx 1 node node 7 1700000000 .claude -> .agents',
            ].join('\n'),
            stderr: '',
            exitCode: 0,
          })
        } else {
          execResults.set(id, { stdout: 'hello from docker\n', stderr: 'warn line\n', exitCode: 0 })
        }
        return sendJson(201, { Id: id })
      }
      if (req.method === 'POST' && apiPath.startsWith('/exec/') && apiPath.endsWith('/start')) {
        const id = apiPath.split('/')[2]
        const data = execResults.get(id) ?? { stdout: '', stderr: '', exitCode: 0 }
        res.statusCode = 200
        res.end(
          Buffer.concat([
            encodeDockerMuxFrame(1, data.stdout),
            encodeDockerMuxFrame(2, data.stderr),
          ]),
        )
        return
      }
      if (req.method === 'GET' && apiPath.startsWith('/exec/') && apiPath.endsWith('/json')) {
        const id = apiPath.split('/')[2]
        const data = execResults.get(id) ?? { exitCode: 0 }
        return sendJson(200, { Running: false, ExitCode: data.exitCode })
      }
      if (req.method === 'POST' && apiPath === '/containers/abc123def4567890/update') {
        return sendJson(200, { Warnings: [] })
      }
      if (req.method === 'GET' && apiPath.startsWith('/containers/abc123def4567890/archive')) {
        res.statusCode = 200
        return res.end(Buffer.from('FAKE-TAR-BYTES'))
      }
      if (req.method === 'PUT' && apiPath.startsWith('/containers/abc123def4567890/archive')) {
        res.statusCode = 200
        return res.end()
      }
      if (req.method === 'POST' && apiPath === '/volumes/create') {
        return sendJson(201, { Name: bodyJson?.Name })
      }
      if (req.method === 'GET' && apiPath === '/volumes/vol-proj-1') {
        return sendJson(200, { Name: 'vol-proj-1' })
      }
      if (req.method === 'GET' && apiPath === '/volumes') {
        return sendJson(200, {
          Volumes: [
            { Name: 'mol-attached', CreatedAt: '2026-10-01T00:00:00Z', UsageData: { Size: 1024 } },
            { Name: 'mol-orphan', CreatedAt: '2026-10-01T00:00:00Z', UsageData: { Size: -1 } },
          ],
        })
      }
      if (req.method === 'GET' && apiPath.startsWith('/volumes?filters=')) {
        return sendJson(200, { Volumes: [{ Name: 'mol-orphan' }] })
      }
      if (req.method === 'POST' && apiPath.startsWith('/commit?')) {
        commitCalls++
        const tag = url.searchParams.get('tag')
        templates.set(tag, {
          Id: `sha256:tpl-${tag}`,
          Created: '2026-10-02T12:00:00Z',
          Size: 4096,
          Config: {
            Labels: {
              'molecule-sandbox.template.id': tag,
              'molecule-sandbox.template.label': 'v1',
            },
          },
        })
        return sendJson(201, { Id: `sha256:tpl-${tag}` })
      }
      if (req.method === 'GET' && apiPath.startsWith('/images/') && apiPath.endsWith('/json')) {
        const ref = decodeURIComponent(apiPath.slice('/images/'.length, -'/json'.length))
        const tag = ref.split(':')[1]
        if (tag === 'tpl-in-use') {
          return sendJson(200, {
            Id: 'sha256:tplinuse',
            Created: '2026-10-01T00:00:00Z',
            Size: 2048,
            Config: { Labels: {} },
          })
        }
        const tpl = templates.get(tag)
        if (!tpl) return sendJson(404, { message: 'no such image' })
        return sendJson(200, tpl)
      }
      if (req.method === 'DELETE' && apiPath.startsWith('/containers/')) {
        res.statusCode = 204
        return res.end()
      }
      if (req.method === 'DELETE' && apiPath.startsWith('/volumes/')) {
        res.statusCode = 204
        return res.end()
      }
      sendJson(404, { message: `Unhandled ${req.method} ${apiPath}` })
    })
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port

  try {
    const provider = dockerPkg.createProvider({
      host: '127.0.0.1',
      port,
      previewUrlTemplate: 'http://preview.local:{port}',
    })

    const defaultPorts = dockerPkg.resolvePublishPorts()
    const customPorts = dockerPkg.resolvePublishPorts([3000, 5173, 3000])
    let badPortError = null
    try {
      dockerPkg.resolvePublishPorts([70000])
    } catch (e) {
      badPortError = e.message
    }

    let transientAttempts = 0
    const retryResult = await dockerPkg.withTransientRetry(
      async () => {
        transientAttempts++
        if (transientAttempts < 2) throw new Error('Docker API timeout: POST /containers/create')
        return 'ok-after-retry'
      },
      { label: 'test-op', delayMs: () => 1 },
    )

    const sbx = await provider.create({
      projectId: input.projectId,
      volumeName: 'vol-proj-1',
      env: { NODE_ENV: 'development' },
      labels: { 'custom.tier': 'pro', 'molecule-sandbox.managed': 'forged' },
      publishPorts: [5173, 4000],
      restartPolicy: 'on-failure',
      resources: { cpu: 2, memoryMB: 512, pidsLimit: 256 },
    })

    const createdStatus = sbx.status
    await sbx.start()
    const startedStatus = sbx.status
    const preview5173 = sbx.getPreviewUrl()
    const preview4000 = sbx.getPreviewUrl(4000)

    const execRes = await sbx.exec('echo hi', { cwd: '/workspace/app' })
    const dirEntries = await sbx.readDir('/workspace')

    const hib1 = await sbx.hibernate()
    const res1 = await sbx.resume()
    const hib2 = await sbx.hibernate()
    const res2 = await sbx.resume()

    await sbx.setResources({ cpu: 1.5, memoryMB: 1024 })
    let diskError = null
    try {
      await sbx.setResources({ diskMB: 1024 })
    } catch (e) {
      diskError = e.message
    }

    const exportedChunks = []
    for await (const chunk of await sbx.exportFiles('/workspace')) {
      exportedChunks.push(Buffer.from(chunk))
    }
    const exportedText = Buffer.concat(exportedChunks).toString('utf8')

    const desc = await provider.describe(sbx.id)
    const missingGet = await provider.get('missing123')
    const invalidGet = await provider.get('../etc/passwd')
    const volumes = await provider.listVolumes({ namePrefix: 'mol-' })
    const unattachedVolumes = await provider.listVolumes({ namePrefix: 'mol-', attached: false })

    const tpl = await provider.commitTemplate({
      sandboxId: sbx.id,
      templateId: 'snap-1',
      label: 'v1',
    })
    let removeInUseError = null
    try {
      await provider.removeTemplate('tpl-in-use')
    } catch (e) {
      removeInUseError = e.message
    }

    const cap = await provider.capacity()
    await provider.destroy(sbx.id)

    const createReq = recorded.find((r) => r.method === 'POST' && r.path === '/containers/create')
    const updateReq = recorded.find(
      (r) => r.method === 'POST' && r.path === `/containers/${sbx.id}/update`,
    )

    return {
      name: provider.name,
      hostingCapabilities: provider.hostingCapabilities,
      defaultPorts,
      customPorts,
      badPortError,
      retryResult,
      transientAttempts,
      createdId: sbx.id,
      createdStatus,
      startedStatus,
      preview5173,
      preview4000,
      createLabels: createReq?.body?.Labels,
      createHostConfig: {
        NanoCPUs: createReq?.body?.HostConfig?.NanoCPUs,
        Memory: createReq?.body?.HostConfig?.Memory,
        MemorySwap: createReq?.body?.HostConfig?.MemorySwap,
        PidsLimit: createReq?.body?.HostConfig?.PidsLimit,
        NetworkMode: createReq?.body?.HostConfig?.NetworkMode,
        CapDrop: createReq?.body?.HostConfig?.CapDrop,
        CapAdd: createReq?.body?.HostConfig?.CapAdd,
        RestartPolicy: createReq?.body?.HostConfig?.RestartPolicy,
        Binds: createReq?.body?.HostConfig?.Binds,
      },
      execRes,
      dirEntries,
      hib1,
      res1,
      hib2,
      res2,
      updateBody: updateReq?.body,
      diskError,
      exportedText,
      desc,
      missingGet,
      invalidGet,
      volumes,
      unattachedVolumes,
      tpl,
      commitCalls,
      removeInUseError,
      cap,
    }
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

async function runE2b(input) {
  const createCalls = []
  const connectCalls = []
  const killCalls = []
  const networkCalls = []
  const snapshotDeletes = []
  const volumes = new Map([
    ['vol-attached', { name: 'vol-attached', volumeId: 'vid-1' }],
    ['vol-free', { name: 'vol-free', volumeId: 'vid-2' }],
  ])
  const snapshots = new Map([
    ['snap-in-use', { snapshotId: 'team/snap-in-use:latest', names: ['team/snap-in-use:latest'] }],
    ['snap-idle', { snapshotId: 'team/snap-idle:latest', names: ['team/snap-idle:latest'] }],
  ])

  class FakeNotFoundError extends Error {
    constructor(msg) {
      super(msg)
      this.name = 'SandboxNotFoundError'
    }
  }

  const makeSbx = (sandboxId, egressMode = 'filtered') => ({
    sandboxId,
    getHost: (port) => `${port}-${sandboxId}.e2b.app`,
    setTimeout: async () => {},
    kill: async () => true,
    pause: async () => true,
    isRunning: async () => true,
    updateNetwork: async (opts) => {
      networkCalls.push({ sandboxId, opts })
    },
    files: {
      read: async (path, opts) => {
        if (opts?.format === 'bytes') return new Uint8Array(Buffer.from(`BYTES:${path}`))
        return `TEXT:${path}`
      },
      write: async () => {},
      list: async () => [],
      remove: async () => {},
    },
    commands: {
      run: async (cmd, opts) => {
        const res = (() => {
          if (cmd.includes('curl ') && cmd.includes('registry.npmjs.org')) {
            return { stdout: egressMode === 'no-net' ? '000' : '200', stderr: '', exitCode: 0 }
          }
          if (cmd.includes('curl ') && (cmd.includes('example.com') || cmd.includes('1.1.1.1'))) {
            return { stdout: egressMode === 'open' ? '200' : '000', stderr: '', exitCode: 0 }
          }
          if (cmd.startsWith('ls -la')) {
            return {
              stdout: [
                'total 8',
                'drwxr-xr-x 2 user user 4096 1700000000 .',
                'drwxr-xr-x 2 user user 4096 1700000000 ..',
                '-rw-r--r-- 1 user user 128 1700000000 app.ts',
                'lrwxrwxrwx 1 user user 7 1700000000 .claude -> .agents',
              ].join('\n'),
              stderr: '',
              exitCode: 0,
            }
          }
          if (cmd === 'exit 7') {
            const err = new Error('exit status 7')
            err.result = { stdout: '', stderr: 'failed', exitCode: 7 }
            throw err
          }
          return { stdout: 'ok', stderr: '', exitCode: 0 }
        })()
        if (opts?.background) {
          return {
            pid: 42,
            wait: async () => res,
            sendStdin: async () => {},
            kill: async () => true,
          }
        }
        return res
      },
    },
  })

  let counter = 0
  let egressMode = 'filtered'
  const fakeClient = {
    create: async (templateId, opts) => {
      counter++
      createCalls.push({ templateId, opts })
      return makeSbx(`sbx-${counter}`, egressMode)
    },
    connect: async (sandboxId, opts) => {
      connectCalls.push({ sandboxId, opts })
      if (sandboxId === 'missing') throw new FakeNotFoundError('not found')
      if (sandboxId === 'boom') throw new Error('503 upstream')
      return makeSbx(sandboxId)
    },
    list: async () => [
      {
        sandboxId: 'sbx-running',
        state: 'running',
        name: 'snap-in-use',
        volumeMounts: [{ name: 'vol-attached', path: '/workspace/app' }],
      },
      { sandboxId: 'sbx-paused', state: 'paused', name: 'base' },
    ],
    kill: async (id) => {
      killCalls.push(id)
      return true
    },
    getInfo: async (id) => {
      if (id === 'missing') throw new FakeNotFoundError('not found')
      if (id === 'sbx-paused') {
        return {
          sandboxId: id,
          state: 'paused',
          templateId: 'tpl-golden',
          metadata: { projectId: 'proj-paused', tier: 'pro' },
          startedAt: '2026-10-01T08:00:00.000Z',
          lifecycle: { autoResume: false },
          volumeMounts: [{ name: 'vol-attached', path: '/workspace/app' }],
        }
      }
      return {
        sandboxId: id,
        state: 'running',
        templateId: 'tpl-golden',
        metadata: { projectId: input.projectId },
        startedAt: '2026-10-01T09:00:00.000Z',
        lifecycle: { autoResume: false },
        volumeMounts: [{ name: 'vol-attached', path: '/workspace/app' }],
      }
    },
    isNotFound: (err) => err instanceof FakeNotFoundError,
    createVolume: async (name) => {
      const v = { name, volumeId: `vid-${name}` }
      volumes.set(name, v)
      return v
    },
    listVolumes: async () => [...volumes.values()],
    destroyVolume: async (vid) => {
      for (const [k, v] of volumes) {
        if (v.volumeId === vid) volumes.delete(k)
      }
      return true
    },
    createSnapshot: async (_sandboxId, name) => {
      const s = { snapshotId: `team/${name}:v1`, names: [`team/${name}:v1`] }
      snapshots.set(name, s)
      return s
    },
    listSnapshots: async (opts) => {
      if (opts?.name) {
        const found = snapshots.get(opts.name)
        return found ? [found] : []
      }
      return [...snapshots.values()]
    },
    deleteSnapshot: async (snapshotId) => {
      snapshotDeletes.push(snapshotId)
      return true
    },
  }

  const provider = e2bPkg.createProvider(
    {
      templateId: 'molecule-superset',
      defaultPreviewPort: 5173,
      defaultAllowOut: ['registry.npmjs.org'],
    },
    fakeClient,
  )

  let volumeNoMountErr = null
  try {
    await provider.create({ projectId: input.projectId, volumeName: 'vol-x', env: {} })
  } catch (e) {
    volumeNoMountErr = e.message
  }

  const sbx = await provider.create({
    projectId: input.projectId,
    env: { FOO: 'bar' },
    volumeName: 'vol-attached',
    volumeMountPath: '/workspace/app',
  })

  const nonZeroExec = await sbx.exec('exit 7')
  const dirEntries = await sbx.readDir('/workspace')
  const hib = await sbx.hibernate()
  const res = await sbx.resume()
  await sbx.applyNetwork([], { open: true })

  const descPaused = await provider.describe('sbx-paused')
  const descMissing = await provider.describe('missing')
  const getMissing = await provider.get('missing')
  let getBoomErr = null
  try {
    await provider.get('boom')
  } catch (e) {
    getBoomErr = e.message
  }

  const listed = await provider.list('u1')
  const ro = await provider.readOnly(sbx.id)
  const roBytes = ro
    ? Buffer.from(await ro.readFileBytes('/workspace/a.txt')).toString('utf8')
    : null

  const vols = await provider.listVolumes()
  const unattachedVols = await provider.listVolumes({ attached: false })

  let shadowedCaptureErr = null
  try {
    await provider.commitTemplate({
      sandboxId: sbx.id,
      templateId: 'snap-new',
      capturePaths: ['/workspace/app/src'],
    })
  } catch (e) {
    shadowedCaptureErr = e.message
  }
  const committed = await provider.commitTemplate({
    sandboxId: sbx.id,
    templateId: 'snap-new',
    capturePaths: ['/workspace/other'],
    label: 'fresh',
  })
  const listedTpls = await provider.listTemplates({ idPrefix: 'snap-' })
  let removeInUseErr = null
  try {
    await provider.removeTemplate('snap-in-use')
  } catch (e) {
    removeInUseErr = e.message
  }
  await provider.removeTemplate('snap-idle')

  egressMode = 'filtered'
  const egressFiltered = await provider.verifyEgress()
  egressMode = 'open'
  const egressOpen = await provider.verifyEgress()
  egressMode = 'no-net'
  const egressInconclusive = await provider.verifyEgress()

  return {
    name: provider.name,
    hostingCapabilities: provider.hostingCapabilities,
    nonPublicCidrs: [...e2bPkg.NON_PUBLIC_IPV4_CIDRS],
    classifyFiltered: e2bPkg.classifyEgressProbe({
      allowed: '200',
      deniedHost: '000',
      deniedIp: '000',
    }),
    classifyOpen: e2bPkg.classifyEgressProbe({
      allowed: '200',
      deniedHost: '200',
      deniedIp: '000',
    }),
    classifyInconclusive: e2bPkg.classifyEgressProbe({
      allowed: '000',
      deniedHost: '000',
      deniedIp: '000',
    }),
    volumeNoMountErr,
    createdId: sbx.id,
    previewUrl: sbx.previewUrl,
    preview4000: sbx.getPreviewUrl(4000),
    createLifecycle: createCalls[0]?.opts?.lifecycle,
    createVolumeMounts: createCalls[0]?.opts?.volumeMounts,
    networkCalls,
    nonZeroExec,
    dirEntries,
    hib,
    res,
    descPaused,
    descMissing,
    getMissing,
    getBoomErr,
    listedIds: listed.map((s) => s.id),
    listConnectOpts: connectCalls.find((c) => c.sandboxId === 'sbx-running')?.opts ?? null,
    roBytes,
    vols,
    unattachedVols,
    shadowedCaptureErr,
    committed: {
      id: committed.id,
      ref: committed.ref,
      sizeBytes: committed.sizeBytes,
      label: committed.label,
      inUse: committed.inUse,
    },
    listedTpls,
    removeInUseErr,
    snapshotDeletes,
    egressFiltered,
    egressOpen,
    egressInconclusive,
    killCalls,
  }
}

async function runFlyio(input) {
  flyioPkg.resetFlyPacerForTests()
  const prevGap = process.env.FLY_API_MIN_REQUEST_GAP_MS
  process.env.FLY_API_MIN_REQUEST_GAP_MS = '0'

  try {
    const requests = []
    let machineState = 'started'
    let networkPolicies = []
    let execOverrideCode = 0

    const mockFetch = async (url, init = {}) => {
      const method = init.method ?? 'GET'
      const body = init.body ? JSON.parse(init.body) : null
      const parsedUrl = new URL(url)
      const path = parsedUrl.pathname.replace(/^\/v1/, '') + parsedUrl.search
      requests.push({ method, path, body })

      const resp = (status, data) => ({
        status,
        headers: { get: () => null },
        text: async () => (data === null ? '' : JSON.stringify(data)),
      })

      if (method === 'GET' && path.startsWith('/apps?org_slug=')) {
        return resp(200, {
          total_apps: 2,
          apps: [{ name: 'mol-sandbox-proj-1' }, { name: 'other-unrelated-app' }],
        })
      }
      if (method === 'GET' && path === '/apps/mol-sandbox-proj-1') {
        return resp(404, { error: 'not found' })
      }
      if (method === 'GET' && /^\/apps\/mol-sandbox-egress-probe-[a-f0-9]+$/.test(path)) {
        return resp(404, { error: 'not found' })
      }
      if (method === 'POST' && path === '/apps') {
        return resp(201, { name: body.name })
      }
      if (method === 'GET' && path.endsWith('/network_policies')) {
        return resp(200, networkPolicies)
      }
      if (method === 'POST' && path.endsWith('/network_policies')) {
        networkPolicies = [{ id: 'pol-1', name: body.name, rules: body.rules }]
        return resp(200, { id: 'pol-1' })
      }
      if (method === 'POST' && path === '/apps/tenant-pg/ip_assignments') {
        return resp(200, { ip: 'fdaa:0:1::2', network: body.network })
      }
      if (method === 'GET' && path === '/apps/tenant-pg/ip_assignments') {
        return resp(200, {
          ips: [{ ip: 'fdaa:0:1::2', network: { name: 'mol-sandbox-proj-1', org_slug: 'acme' } }],
        })
      }
      if (method === 'DELETE' && path.startsWith('/apps/tenant-pg/ip_assignments/')) {
        return resp(204, null)
      }
      if (method === 'POST' && path.endsWith('/machines')) {
        return resp(200, { id: 'mach01', state: 'started', config: body.config })
      }
      if (method === 'GET' && path.includes('/wait?state=started')) {
        return resp(200, { ok: true })
      }
      if (method === 'GET' && path === '/apps/mol-sandbox-proj-1/machines/mach01') {
        return resp(200, {
          id: 'mach01',
          name: 'attempt-1',
          region: 'iad',
          state: machineState,
          created_at: '2026-10-01T00:00:00Z',
          events: [{ type: 'start', timestamp: 1700000000000 }],
          config: {
            image: 'registry.fly.io/molecule-sandbox:latest',
            metadata: {
              'molecule-sandbox.managed': 'true',
              'molecule-sandbox.projectId': input.projectId,
              'molecule-sandbox.privateRoutes': 'tenant-pg=fdaa:0:1::2',
            },
            services: [
              { protocol: 'tcp', internal_port: 5173, ports: [{ port: 443 }], autostop: 'off' },
            ],
          },
        })
      }
      if (method === 'GET' && path === '/apps/mol-sandbox-proj-1/machines/destroyed1') {
        return resp(200, { id: 'destroyed1', state: 'destroyed' })
      }
      if (method === 'GET' && path === '/apps/mol-sandbox-proj-1/machines/missing1') {
        return resp(404, { error: 'not found' })
      }
      if (method === 'GET' && path === '/apps/mol-sandbox-proj-1/machines') {
        return resp(200, [
          {
            id: 'mach01',
            state: machineState,
            created_at: '2026-10-01T00:00:00Z',
            events: [{ type: 'start', timestamp: 1700000000000 }],
            config: {
              image: 'registry.fly.io/molecule-sandbox:latest',
              metadata: {
                'molecule-sandbox.managed': 'true',
                'molecule-sandbox.projectId': input.projectId,
              },
            },
          },
        ])
      }
      if (method === 'POST' && path === '/apps/mol-sandbox-proj-1/machines/mach01') {
        return resp(200, { id: 'mach01', state: 'started' })
      }
      if (method === 'POST' && path === '/apps/mol-sandbox-proj-1/machines/mach01/suspend') {
        machineState = 'suspended'
        return resp(200, {})
      }
      if (method === 'POST' && path === '/apps/mol-sandbox-proj-1/machines/mach01/start') {
        machineState = 'started'
        return resp(200, {})
      }
      if (method === 'POST' && path.endsWith('/exec')) {
        const cmd = body?.command?.[2] ?? ''
        if (cmd.includes('ls -la')) {
          return resp(200, {
            stdout:
              'total 4\ndrwxr-xr-x 2 root root 4096 1700000000 src\n-rw-r--r-- 1 root root 19 1700000000 readme.md\n',
            stderr: '',
            exit_code: 0,
          })
        }
        if (cmd.includes("require('net')")) {
          return resp(200, { stdout: '', stderr: '', exit_code: execOverrideCode })
        }
        return resp(200, { stdout: 'fly-exec-ok\n', stderr: '', exit_code: 0 })
      }
      if (method === 'DELETE' && path.includes('/machines/')) {
        return resp(200, {})
      }
      if (method === 'DELETE' && path.startsWith('/apps/')) {
        return resp(200, {})
      }
      return resp(404, { error: `Unhandled ${method} ${path}` })
    }

    const client = new flyioPkg.FlyApiClient({
      token: () => 'fly-test-token',
      baseUrl: flyioPkg.normalizeApiUrl('https://api.machines.dev'),
      fetchImpl: mockFetch,
      sleep: async () => {},
    })

    const provider = flyioPkg.createProvider(
      {
        orgSlug: 'acme',
        egressAllowedPorts: [
          { protocol: 'tcp', port: 3128 },
          { protocol: 'udp', port: 53 },
        ],
        privateServices: [{ app: 'tenant-pg', port: 5432 }],
      },
      client,
      null,
    )

    const longProjectId =
      'very-long-project-identifier-that-definitely-exceeds-fly-sixty-three-chars'
    const shortApp = flyioPkg.appNameForProject('mol-sandbox', input.projectId)
    const hashedApp = flyioPkg.appNameForProject('mol-sandbox', longProjectId)

    const sbx = await provider.create({
      projectId: input.projectId,
      env: { DATABASE_URL: 'postgres://u:p@tenant-pg.flycast:5432/db' },
    })

    const execRes = await sbx.exec('echo hi', { timeout: 10_000 })
    const dirEntries = await sbx.readDir('/workspace')
    await sbx.sleep()
    const sleepingStatus = sbx.status
    await sbx.wake()
    const awakeStatus = sbx.status

    await provider.activate(sbx.id, { command: ['node', 'server.js'], idleAction: 'suspend' })

    const getDestroyed = await provider.get('mol-sandbox-proj-1:destroyed1')
    const getMissing = await provider.get('mol-sandbox-proj-1:missing1')
    const getMalformed = await provider.get('bare-id-no-colon')
    const found = await provider.find({ projectId: input.projectId })

    execOverrideCode = 0
    const egressFiltered = await provider.verifyEgress()

    let undeclaredFlycastErr = null
    try {
      flyioPkg.assertPrivateRoutesForEnv(
        { DATABASE_URL: 'postgres://u:p@secret-db.flycast:5432/db' },
        [{ app: 'tenant-pg', port: 5432 }],
      )
    } catch (e) {
      undeclaredFlycastErr = e.message
    }

    const driftVerdict = flyioPkg.verdictForProbeExit(0, {
      app: 'demo-app',
      targets: [{ host: '1.1.1.1', port: 443 }],
      policyPorts: [{ protocol: 'tcp', port: 3128 }],
      appliedPolicyPorts: [
        { protocol: 'tcp', port: 3128 },
        { protocol: 'tcp', port: 443 },
      ],
    })

    return {
      name: provider.name,
      hostingCapabilities: provider.hostingCapabilities,
      defaultIdleAction: provider.defaultIdleAction,
      shortApp,
      hashedApp,
      namespace: flyioPkg.appNameNamespace('mol-sandbox'),
      sandboxId: sbx.id,
      parsedId: flyioPkg.parseSandboxId(sbx.id),
      previewUrl: sbx.previewUrl,
      mappedStates: {
        started: flyioPkg.mapMachineState('started'),
        suspended: flyioPkg.mapMachineState('suspended'),
        starting: flyioPkg.mapMachineState('starting'),
        failed: flyioPkg.mapMachineState('failed'),
      },
      failedChecks: {
        failed: flyioPkg.isFailedState('failed'),
        launch_failed: flyioPkg.isFailedState('launch_failed'),
        stopped: flyioPkg.isFailedState('stopped'),
      },
      normalizeUrls: {
        empty: flyioPkg.normalizeApiUrl(undefined),
        bare: flyioPkg.normalizeApiUrl('https://api.machines.dev/'),
        withPath: flyioPkg.normalizeApiUrl('http://_api.internal:4280/v1'),
      },
      retryDelays: {
        a1: flyioPkg.retryDelayMs(1),
        a2: flyioPkg.retryDelayMs(2),
        a5: flyioPkg.retryDelayMs(5),
        header: flyioPkg.retryDelayMs(1, '3'),
        clamped: flyioPkg.retryDelayMs(1, '99'),
      },
      mergedPorts: flyioPkg.mergeEgressPorts(
        [
          { protocol: 'tcp', port: 3128 },
          { protocol: 'udp', port: 53 },
        ],
        [{ app: 'tenant-pg', port: 5432 }],
      ),
      parsedServices: flyioPkg.parsePrivateServices('tenant-pg:5432,proxy:3129,tenant-pg:5432'),
      parsedTargets: flyioPkg.parseEgressProbeTargets(
        '1.1.1.1:443,[2606:4700:4700::1111]:443,bad.host:443',
      ),
      parsedAllowedPorts: flyioPkg.parseEgressAllowedPorts('tcp:3128,udp:53,8080'),
      encodedRoutes: flyioPkg.encodePrivateRoutes({ 'tenant-pg': 'fdaa:0:1::2' }),
      decodedRoutes: flyioPkg.decodePrivateRoutes('tenant-pg=fdaa:0:1::2'),
      undeclaredFlycastErr,
      execRejectionResult: flyioPkg.toExecResult({
        stdout: '',
        stderr: 'Unhandled rejection: Rejection([PayloadTooLarge])',
        exit_code: 0,
      }),
      execSignalResult: flyioPkg.toExecResult({ stdout: '', stderr: '', exit_signal: 9 }),
      execRes,
      dirEntries,
      sleepingStatus,
      awakeStatus,
      getDestroyed,
      getMissing,
      getMalformed,
      found,
      egressFiltered,
      driftVerdict,
      archiveMember: flyioPkg.archiveMember('/workspace/app/'),
      hasLiveLeaseFresh: flyioPkg.hasLiveLease(
        [{ key: 'k', size: 1, lastModified: '2026-10-01T00:05:00.000Z' }],
        600_000,
        Date.parse('2026-10-01T00:10:00.000Z'),
      ),
      hasLiveLeaseStale: flyioPkg.hasLiveLease(
        [{ key: 'k', size: 1, lastModified: '2026-10-01T00:00:00.000Z' }],
        600_000,
        Date.parse('2026-10-01T00:20:00.000Z'),
      ),
      policyApplied:
        requests.find((r) => r.method === 'POST' && r.path.endsWith('/network_policies'))?.body ??
        null,
    }
  } finally {
    if (prevGap === undefined) delete process.env.FLY_API_MIN_REQUEST_GAP_MS
    else process.env.FLY_API_MIN_REQUEST_GAP_MS = prevGap
  }
}

async function runSprites(input) {
  const execCalls = []
  const policyCalls = []
  const resourceCalls = []
  const files = new Map()
  const services = new Map()
  const deletedSprites = []
  let egressCanaryOk = false
  let egressAllowedOk = true

  const makeSprite = (name, status = 'running') => ({
    name,
    url: `https://${name}.sprites.app`,
    status,
    execFile: async (file, args, options) => {
      execCalls.push({ name, file, args, options })
      const cmd = args[1] ?? ''
      if (cmd.includes('https://example.com')) {
        return { stdout: egressCanaryOk ? 'OK\n' : 'BLOCKED\n', stderr: '', exitCode: 0 }
      }
      if (cmd.includes('https://registry.npmjs.org')) {
        return { stdout: egressAllowedOk ? 'OK\n' : 'BLOCKED\n', stderr: '', exitCode: 0 }
      }
      if (cmd === 'fail-cmd') {
        const err = new Error('exit 3')
        err.result = { stdout: 'partial', stderr: 'boom', exitCode: 3 }
        throw err
      }
      return { stdout: 'sprite-ok\n', stderr: '', exitCode: 0 }
    },
    filesystem: () => ({
      readFile: async (p) => {
        if (!files.has(p)) throw new Error(`ENOENT: ${p}`)
        return files.get(p)
      },
      writeFile: async (p, data) => {
        files.set(p, typeof data === 'string' ? data : Buffer.from(data).toString('utf8'))
      },
      readdir: async (p) => {
        if (p === '/missing') throw new Error('ENOENT')
        return [
          { name: 'src', isDirectory: () => true },
          { name: 'index.ts', isDirectory: () => false },
        ]
      },
      rm: async (p) => {
        files.delete(p)
      },
    }),
    updateNetworkPolicy: async (policy) => {
      policyCalls.push({ name, policy })
    },
    updateResourcesPolicy: async (policy) => {
      resourceCalls.push({ name, policy })
    },
    getService: async (svcName) => {
      if (!services.has(svcName)) throw new Error('service not found')
      return services.get(svcName)
    },
    createService: async (svcName, cfg) => {
      services.set(svcName, cfg)
      return (async function* () {
        yield { line: 'started' }
      })()
    },
    stopService: async () => {},
    deleteService: async (svcName) => {
      services.delete(svcName)
    },
  })

  const sprites = new Map()
  const fakeClient = {
    sprite: (name) => sprites.get(name) ?? makeSprite(name),
    createSprite: async (name) => {
      if (sprites.has(name)) throw new Error(`Sprite ${name} already exists`)
      const sp = makeSprite(name, 'running')
      sprites.set(name, sp)
      return sp
    },
    getSprite: async (name) => {
      if (!sprites.has(name)) {
        const err = new Error('not found')
        err.statusCode = 404
        throw err
      }
      return sprites.get(name)
    },
    listSprites: async (opts) => {
      if (!opts?.continuationToken) {
        return {
          sprites: [
            { name: 'mol-one', status: 'running' },
            { name: 'mol-two', status: 'warm' },
          ],
          hasMore: true,
          nextContinuationToken: 'page-2',
        }
      }
      return {
        sprites: [{ name: 'mol-three', status: 'cold' }],
        hasMore: false,
      }
    },
    deleteSprite: async (name) => {
      deletedSprites.push(name)
      if (!sprites.has(name)) {
        const err = new Error('not found')
        err.statusCode = 404
        throw err
      }
      sprites.delete(name)
    },
  }

  const provider = spritesPkg.createProvider(
    {
      namePrefix: 'mol-',
      extraViteAllowedHosts: ['preview.example.dev'],
      defaultNetworkRules: [{ domain: 'registry.npmjs.org', action: 'allow' }],
      egressPropagationMs: 0,
    },
    fakeClient,
  )

  let templateErr = null
  try {
    await provider.create({ projectId: input.projectId, templateId: 'tpl-1', env: {} })
  } catch (e) {
    templateErr = e.message
  }

  let badEnvErr = null
  try {
    await provider.create({ projectId: input.projectId, env: { 'BAD-NAME': 'x' } })
  } catch (e) {
    badEnvErr = e.message
  }

  const sbx = await provider.create({
    projectId: input.projectId,
    env: { APP_ENV: 'dev', NODE_OPTIONS: '--max-old-space-size=2048' },
  })
  // Adopting an already-existing sprite on retry.
  const adopted = await provider.create({ projectId: input.projectId, env: { APP_ENV: 'dev' } })

  const failExec = await sbx.exec('fail-cmd')
  await sbx.writeFile('/workspace/hello.txt', 'hello-sprite')
  const readBack = await sbx.readFile('/workspace/hello.txt')
  const dirEntries = await sbx.readDir('/workspace')
  await sbx.setResources({ memoryMB: 2048 })
  let cpuErr = null
  try {
    await sbx.setResources({ cpu: 2 })
  } catch (e) {
    cpuErr = e.message
  }

  const listed = await provider.list('u1')
  const missingGet = await provider.get('mol-nonexistent')
  await provider.destroy('mol-nonexistent')

  const rawSprite = sprites.get(sbx.id)
  await spritesPkg.ensureService(rawSprite, {
    name: 'vite',
    cmd: 'npx',
    args: ['vite', '--port', '5173'],
    dir: '/workspace/app',
    httpPort: 5173,
  })
  await spritesPkg.ensureService(rawSprite, {
    name: 'vite',
    cmd: 'npx',
    args: ['vite', '--port', '5174'],
    dir: '/workspace/app',
    httpPort: 5174,
  })

  egressCanaryOk = false
  egressAllowedOk = true
  const egressFiltered = await provider.verifyEgress()

  egressCanaryOk = true
  const egressOpen = await provider.verifyEgress()

  egressCanaryOk = false
  egressAllowedOk = false
  const egressInconclusive = await provider.verifyEgress()

  return {
    name: provider.name,
    shimPath: spritesPkg.SPRITES_ACCESS_SHIM_PATH,
    shimHasStatFallback: spritesPkg.SPRITES_ACCESS_SHIM_SOURCE.includes('fs.statSync(path)'),
    spriteName: spritesPkg.spriteNameFor('mol-', 'My_Project_01!!'),
    mappedStatuses: {
      running: spritesPkg.mapSpriteStatus('running'),
      warm: spritesPkg.mapSpriteStatus('warm'),
      cold: spritesPkg.mapSpriteStatus('cold'),
      booting: spritesPkg.mapSpriteStatus('booting'),
    },
    renderedEnv: spritesPkg.renderPlatformEnv({ A: "it's\nline2", B: 'plain' }),
    templateErr,
    badEnvErr,
    createdId: sbx.id,
    adoptedId: adopted.id,
    previewUrl: sbx.previewUrl,
    previewOtherPort: sbx.getPreviewUrl(4000),
    failExec,
    readBack,
    dirEntries,
    resourceCalls,
    cpuErr,
    listed: listed.map((s) => ({ id: s.id, status: s.status })),
    missingGet,
    finalService: services.get('vite'),
    policyCallsCount: policyCalls.length,
    egressFiltered,
    egressOpen,
    egressInconclusive,
    probeDeleted: deletedSprites.length >= 3,
  }
}

const chunks = []
for await (const chunk of process.stdin) chunks.push(chunk)
const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))

let result
switch (payload.provider) {
  case 'docker':
    result = await runDocker(payload.input)
    break
  case 'e2b':
    result = await runE2b(payload.input)
    break
  case 'flyio':
    result = await runFlyio(payload.input)
    break
  case 'flyio-sprites':
    result = await runSprites(payload.input)
    break
  default:
    throw new Error(`Unknown provider: ${payload.provider}`)
}

process.stdout.write(JSON.stringify(result))
