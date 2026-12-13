import { text as readStdin } from 'node:stream/consumers'
import http from 'node:http'
import { Readable } from 'node:stream'
import * as docker from '@molecule/api-code-sandbox-docker'
import * as e2b from '@molecule/api-code-sandbox-e2b'

// Silence @molecule/api-bond default console logger so stdout is pure JSON.
console.log = () => {}
console.info = () => {}
console.warn = () => {}
console.error = () => {}
console.debug = () => {}

const input = JSON.parse((await readStdin(process.stdin)) || '{}')

async function capture(fn) {
  try {
    return { ok: true, value: await fn() }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      ...(err && typeof err === 'object' && 'code' in err && err.code !== undefined
        ? { code: err.code }
        : {}),
      ...(err && typeof err === 'object' && 'status' in err && err.status !== undefined
        ? { status: err.status }
        : {}),
    }
  }
}

function captureSync(fn) {
  try {
    return { ok: true, value: fn() }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

function encodeDockerMux(stdoutText, stderrText) {
  const chunks = []
  if (stdoutText) {
    const buf = Buffer.from(stdoutText, 'utf8')
    const hdr = Buffer.alloc(8)
    hdr[0] = 1
    hdr.writeUInt32BE(buf.length, 4)
    chunks.push(hdr, buf)
  }
  if (stderrText) {
    const buf = Buffer.from(stderrText, 'utf8')
    const hdr = Buffer.alloc(8)
    hdr[0] = 2
    hdr.writeUInt32BE(buf.length, 4)
    chunks.push(hdr, buf)
  }
  return Buffer.concat(chunks)
}

async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  return Buffer.concat(chunks)
}

async function startDockerStub() {
  const state = {
    networks: new Map([
      [
        'bridge',
        {
          Name: 'bridge',
          Driver: 'bridge',
          IPAM: { Config: [{ Gateway: '172.17.0.1' }] },
          Options: {},
        },
      ],
    ]),
    containers: new Map(),
    volumes: new Map(),
    images: new Map([
      [
        'node:22-slim',
        {
          Id: 'sha256:baseimage111',
          RepoTags: ['node:22-slim'],
          Created: '2026-01-01T00:00:00Z',
          Size: 120_000_000,
          Config: { Labels: {} },
        },
      ],
    ]),
    execs: new Map(),
    checkpoints: new Map(),
    createdPayloads: [],
    updatePayloads: [],
    networkCreatePayloads: [],
    archivePutCalls: [],
    commitCalls: [],
    pushErrorNext: false,
    pullNotFoundNext: false,
    criuUnsupported: false,
    danglingQueryFails: false,
    hostGatewayIp: '172.17.0.1',
    egressMode: 'filtered', // 'filtered' | 'open-internet' | 'open-host' | 'no-gateway'
    failFirstExec409For: new Set(),
    execSeq: 0,
    containerSeq: 0,
    imageSeq: 0,
    files: new Map(),
    tarPayload: Buffer.from('FAKE-TAR-ARCHIVE-BYTES'),
  }

  function makeContainerInspect(c) {
    const ports = {}
    for (const [containerPort, hostBinds] of Object.entries(c.portBindings || {})) {
      ports[containerPort] = hostBinds.map((b, idx) => ({
        HostIp: b.HostIp,
        HostPort: String(32000 + idx + (parseInt(containerPort, 10) % 1000)),
      }))
    }
    const statusMap = {
      running: 'running',
      paused: 'paused',
      exited: 'exited',
      created: 'created',
    }
    return {
      Id: c.id,
      Name: `/${c.name}`,
      Created: c.createdAt,
      Config: {
        Image: c.image,
        Labels: c.labels || {},
        Env: c.env || [],
      },
      State: {
        Status: statusMap[c.state] || 'exited',
        Running: c.state === 'running',
        Paused: c.state === 'paused',
        StartedAt: c.startedAt,
      },
      NetworkSettings: {
        Ports: ports,
        Networks: {
          [c.networkMode || 'molecule-sandbox']: { IPAddress: '172.28.0.2' },
        },
      },
    }
  }

  function jsonRes(res, status, obj) {
    const body = obj === undefined ? '' : JSON.stringify(obj)
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(body)
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const rawPath = url.pathname.replace(/^\/v\d+\.\d+/, '')
    const method = req.method || 'GET'
    const bodyBuf = await readBody(req)
    const bodyText = bodyBuf.toString('utf8')
    const bodyJson =
      bodyText && (req.headers['content-type'] || '').includes('json')
        ? JSON.parse(bodyText)
        : bodyText.startsWith('{')
          ? JSON.parse(bodyText)
          : null

    // Info
    if (method === 'GET' && rawPath === '/info') {
      return jsonRes(res, 200, {
        DockerRootDir: '/var/lib/docker',
        HostGatewayIP: state.egressMode === 'no-gateway' ? '' : state.hostGatewayIp,
      })
    }

    // Networks
    if (method === 'GET' && rawPath.startsWith('/networks/')) {
      const name = decodeURIComponent(rawPath.slice('/networks/'.length))
      if (name === 'bridge' && state.egressMode === 'no-gateway') {
        return jsonRes(res, 200, { Name: 'bridge', IPAM: { Config: [] } })
      }
      const net = state.networks.get(name)
      if (!net) return jsonRes(res, 404, { message: `network ${name} not found` })
      return jsonRes(res, 200, net)
    }
    if (method === 'POST' && rawPath === '/networks/create') {
      state.networkCreatePayloads.push(bodyJson)
      const name = bodyJson?.Name
      const net = {
        Id: `net-${name}`,
        Name: name,
        Driver: bodyJson?.Driver || 'bridge',
        Options: bodyJson?.Options || {},
      }
      state.networks.set(name, net)
      return jsonRes(res, 201, { Id: net.Id })
    }

    // Volumes
    if (method === 'GET' && rawPath === '/volumes') {
      const filtersParam = url.searchParams.get('filters')
      if (filtersParam) {
        if (state.danglingQueryFails) {
          return jsonRes(res, 500, { message: 'dangling filter error' })
        }
        const filters = JSON.parse(filtersParam)
        if (filters.dangling?.includes('true')) {
          const dangling = [...state.volumes.values()].filter((v) => v.dangling)
          return jsonRes(res, 200, { Volumes: dangling })
        }
      }
      return jsonRes(res, 200, { Volumes: [...state.volumes.values()] })
    }
    if (method === 'POST' && rawPath === '/volumes/create') {
      const name = bodyJson?.Name
      if (state.volumes.has(name)) {
        return jsonRes(res, 409, { message: `volume ${name} already exists` })
      }
      const vol = {
        Name: name,
        Driver: 'local',
        Mountpoint: `/var/lib/docker/volumes/${name}/_data`,
        CreatedAt: '2026-01-01T00:00:00Z',
        Labels: bodyJson?.Labels || {},
        dangling: true,
      }
      state.volumes.set(name, vol)
      return jsonRes(res, 201, vol)
    }
    if (rawPath.startsWith('/volumes/')) {
      const name = decodeURIComponent(rawPath.slice('/volumes/'.length))
      if (method === 'GET') {
        const vol = state.volumes.get(name)
        if (!vol) return jsonRes(res, 404, { message: `no such volume: ${name}` })
        return jsonRes(res, 200, vol)
      }
      if (method === 'DELETE') {
        if (!state.volumes.has(name)) {
          return jsonRes(res, 404, { message: `no such volume: ${name}` })
        }
        state.volumes.delete(name)
        res.writeHead(204)
        return res.end()
      }
    }

    // Containers create / list
    if (method === 'POST' && rawPath === '/containers/create') {
      const name = url.searchParams.get('name') || `ctr-${++state.containerSeq}`
      const image = bodyJson?.Image
      if (!state.images.has(image)) {
        return jsonRes(res, 404, { message: `No such image: ${image}` })
      }
      const id = `ctr${String(++state.containerSeq).padStart(12, '0')}`
      const container = {
        id,
        name,
        image,
        env: bodyJson?.Env || [],
        labels: bodyJson?.Labels || {},
        cmd: bodyJson?.Cmd || [],
        portBindings: bodyJson?.HostConfig?.PortBindings || {},
        binds: bodyJson?.HostConfig?.Binds || [],
        networkMode: bodyJson?.HostConfig?.NetworkMode || 'molecule-sandbox',
        state: 'created',
        createdAt: '2026-01-02T03:04:05Z',
        startedAt: '0001-01-01T00:00:00Z',
        probeKind: name.startsWith('mol-egress-probe-l-')
          ? 'listener'
          : name.startsWith('mol-egress-probe-c-')
            ? 'host-client'
            : name.startsWith('mol-egress-probe-')
              ? 'internet'
              : null,
      }
      for (const bind of container.binds) {
        const volName = bind.split(':')[0]
        const v = state.volumes.get(volName)
        if (v) v.dangling = false
      }
      state.containers.set(id, container)
      if (!container.probeKind) {
        state.createdPayloads.push({ name, body: bodyJson })
      }
      return jsonRes(res, 201, { Id: id, Warnings: [] })
    }

    if (method === 'GET' && rawPath === '/containers/json') {
      const filtersParam = url.searchParams.get('filters')
      const filters = filtersParam ? JSON.parse(filtersParam) : {}
      const labelFilters = filters.label || []
      const rows = []
      for (const c of state.containers.values()) {
        if (c.probeKind) continue
        let match = true
        for (const lf of labelFilters) {
          const eq = lf.indexOf('=')
          if (eq === -1) {
            if (!(lf in c.labels)) match = false
          } else {
            const k = lf.slice(0, eq)
            const v = lf.slice(eq + 1)
            if (c.labels[k] !== v) match = false
          }
        }
        if (!match) continue
        rows.push({
          Id: c.id,
          Names: [`/${c.name}`],
          Image: c.image,
          Labels: c.labels,
          State: c.state,
          Status: c.state,
          Created: Math.floor(Date.parse(c.createdAt) / 1000),
          Ports: [],
        })
      }
      return jsonRes(res, 200, rows)
    }

    // Container sub-routes
    const ctrMatch = /^\/containers\/([^/]+)(?:\/(.*))?$/.exec(rawPath)
    if (ctrMatch) {
      const ref = decodeURIComponent(ctrMatch[1])
      const sub = ctrMatch[2] || ''
      let c = state.containers.get(ref)
      if (!c) {
        for (const cand of state.containers.values()) {
          if (cand.name === ref) {
            c = cand
            break
          }
        }
      }
      if (!c) {
        if (ref === 'trigger-500') return jsonRes(res, 500, { message: 'daemon failure' })
        return jsonRes(res, 404, { message: `No such container: ${ref}` })
      }

      if (method === 'GET' && sub === 'json') {
        return jsonRes(res, 200, makeContainerInspect(c))
      }
      if (method === 'POST' && sub === 'start') {
        c.state = 'running'
        c.startedAt = '2026-01-02T03:04:06Z'
        res.writeHead(204)
        return res.end()
      }
      if (method === 'POST' && sub === 'stop') {
        c.state = 'exited'
        res.writeHead(204)
        return res.end()
      }
      if (method === 'POST' && sub === 'pause') {
        c.state = 'paused'
        res.writeHead(204)
        return res.end()
      }
      if (method === 'POST' && sub === 'unpause') {
        c.state = 'running'
        res.writeHead(204)
        return res.end()
      }
      if (method === 'DELETE' && sub === '') {
        state.containers.delete(c.id)
        res.writeHead(204)
        return res.end()
      }
      if (method === 'POST' && sub === 'update') {
        state.updatePayloads.push({ id: c.id, body: bodyJson })
        return jsonRes(res, 200, { Warnings: [] })
      }
      if (method === 'POST' && sub === 'wait') {
        let code = 0
        if (c.probeKind === 'internet') {
          code = state.egressMode === 'open-internet' ? 9 : 0
        } else if (c.probeKind === 'host-client') {
          code = state.egressMode === 'open-host' ? 9 : 0
        } else if (c.probeKind === 'listener') {
          code = state.egressMode === 'open-host' ? 10 : 11
        }
        return jsonRes(res, 200, { StatusCode: code })
      }
      if (method === 'GET' && sub === 'logs') {
        res.writeHead(200, { 'Content-Type': 'text/plain' })
        return res.end(c.probeKind === 'listener' ? 'MOL_LISTENER_READY\n' : '')
      }
      if (sub === 'archive') {
        const archivePath = url.searchParams.get('path') || '/'
        if (method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/x-tar' })
          return res.end(state.tarPayload)
        }
        if (method === 'PUT') {
          state.archivePutCalls.push({ id: c.id, path: archivePath, bytes: bodyBuf.length })
          res.writeHead(200)
          return res.end()
        }
      }
      if (sub === 'checkpoints' && method === 'POST') {
        if (state.criuUnsupported) {
          return jsonRes(res, 501, { message: 'experimental feature checkpoint is not enabled' })
        }
        const cpName = bodyJson?.CheckpointID || 'mol-hibernate'
        state.checkpoints.set(`${c.id}:${cpName}`, { containerId: c.id, name: cpName })
        if (bodyJson?.Exit) c.state = 'exited'
        res.writeHead(201)
        return res.end()
      }
      if (sub.startsWith('checkpoints/') && method === 'DELETE') {
        const cpName = decodeURIComponent(sub.slice('checkpoints/'.length))
        state.checkpoints.delete(`${c.id}:${cpName}`)
        res.writeHead(204)
        return res.end()
      }
      if (method === 'POST' && sub === 'exec') {
        if (state.failFirstExec409For.has(c.id)) {
          state.failFirstExec409For.delete(c.id)
          return jsonRes(res, 409, { message: `Container ${c.id} is not running` })
        }
        const execId = `exec-${++state.execSeq}`
        const cmd = Array.isArray(bodyJson?.Cmd) ? bodyJson.Cmd : []
        const shellCmd = cmd[0] === 'sh' && cmd[1] === '-c' ? cmd[2] : cmd.join(' ')
        state.execs.set(execId, {
          containerId: c.id,
          cmd,
          shellCmd,
          env: bodyJson?.Env || [],
          cwd: bodyJson?.WorkingDir,
        })
        return jsonRes(res, 201, { Id: execId })
      }
    }

    // Exec start / inspect
    const execMatch = /^\/exec\/([^/]+)\/(start|json|resize)$/.exec(rawPath)
    if (execMatch) {
      const execId = decodeURIComponent(execMatch[1])
      const op = execMatch[2]
      const ex = state.execs.get(execId)
      if (!ex) return jsonRes(res, 404, { message: `No such exec instance: ${execId}` })

      if (op === 'start') {
        const cmd = ex.shellCmd || ''
        let stdout = ''
        let stderr = ''
        let exitCode = 0

        if (cmd.includes('__INDETERMINATE__')) {
          ex.exitCode = null
        } else if (cmd.startsWith('cat ')) {
          const pathMatch = /^cat '([^']+)'$/.exec(cmd)
          const p = pathMatch ? pathMatch[1] : ''
          if (state.files.has(p)) {
            stdout = state.files.get(p)
          } else {
            stderr = `cat: ${p}: No such file or directory`
            exitCode = 1
          }
          ex.exitCode = exitCode
        } else if (cmd.includes('| base64 -d > ')) {
          const m = /echo '([^']*)' \| base64 -d > '([^']+)'/.exec(cmd)
          if (m) {
            state.files.set(m[2], Buffer.from(m[1], 'base64').toString('utf8'))
          }
          ex.exitCode = 0
        } else if (cmd.includes('| base64 -d >> ')) {
          const m = /echo '([^']*)' \| base64 -d >> '([^']+)'/.exec(cmd)
          if (m) {
            const prev = state.files.get(m[2]) || ''
            state.files.set(m[2], prev + Buffer.from(m[1], 'base64').toString('utf8'))
          }
          ex.exitCode = 0
        } else if (cmd.startsWith('ls -la --time-style=+%s ')) {
          if (cmd.includes('/missing')) {
            stderr = "ls: cannot access '/missing/': No such file or directory"
            exitCode = 2
          } else {
            stdout =
              [
                'total 12',
                'drwxr-xr-x 2 root root 4096 1700000000 .',
                'drwxr-xr-x 3 root root 4096 1700000000 ..',
                'drwxr-xr-x 2 root root 4096 1700000001 src',
                '-rw-r--r-- 1 root root 42 1700000002 hello.txt',
                'lrwxrwxrwx 1 root root 9 1700000003 link.txt -> hello.txt',
              ].join('\n') + '\n'
          }
          ex.exitCode = exitCode
        } else if (cmd.startsWith('rm -rf ')) {
          const m = /^rm -rf '([^']+)'$/.exec(cmd)
          if (m) state.files.delete(m[1])
          ex.exitCode = 0
        } else if (cmd.includes('echo out && echo err >&2')) {
          stdout = 'out\n'
          stderr = 'err\n'
          ex.exitCode = 0
        } else {
          stdout = `ran:${cmd}`
          ex.exitCode = 0
        }

        res.writeHead(200, { 'Content-Type': 'application/vnd.docker.raw-stream' })
        return res.end(encodeDockerMux(stdout, stderr))
      }

      if (op === 'json') {
        return jsonRes(res, 200, {
          Id: execId,
          Running: false,
          ExitCode: ex.exitCode === undefined ? 0 : ex.exitCode,
        })
      }
      if (op === 'resize') {
        res.writeHead(200)
        return res.end()
      }
    }

    // Commit template
    if (method === 'POST' && rawPath === '/commit') {
      const repo = url.searchParams.get('repo') || ''
      const tag = url.searchParams.get('tag') || ''
      const ref = `${repo}:${tag}`
      const changes = url.searchParams.getAll('changes')
      const labels = {}
      for (const ch of changes) {
        const m = /^LABEL\s+([^=]+)=(.*)$/.exec(ch)
        if (m) labels[m[1]] = m[2].replace(/^"|"$/g, '')
      }
      const imgId = `sha256:tpl${String(++state.imageSeq).padStart(8, '0')}`
      state.images.set(ref, {
        Id: imgId,
        RepoTags: [ref],
        Created: '2026-01-03T00:00:00Z',
        Size: 45_000_000,
        Config: { Labels: labels },
      })
      state.commitCalls.push({ repo, tag, container: url.searchParams.get('container'), labels })
      return jsonRes(res, 201, { Id: imgId })
    }

    // Images
    if (method === 'GET' && rawPath === '/images/json') {
      const filtersParam = url.searchParams.get('filters')
      const filters = filtersParam ? JSON.parse(filtersParam) : {}
      const labelFilters = filters.label || []
      const rows = []
      for (const img of state.images.values()) {
        let match = true
        for (const lf of labelFilters) {
          const eq = lf.indexOf('=')
          if (eq === -1) {
            if (!(lf in (img.Config?.Labels || {}))) match = false
          } else {
            if ((img.Config?.Labels || {})[lf.slice(0, eq)] !== lf.slice(eq + 1)) match = false
          }
        }
        if (!match) continue
        rows.push({
          Id: img.Id,
          RepoTags: img.RepoTags,
          Created: Math.floor(Date.parse(img.Created) / 1000),
          Size: img.Size,
          Labels: img.Config?.Labels || {},
        })
      }
      return jsonRes(res, 200, rows)
    }

    if (method === 'POST' && rawPath === '/images/create') {
      const fromImage = url.searchParams.get('fromImage') || ''
      const tag = url.searchParams.get('tag') || 'latest'
      const fullRef = `${fromImage}:${tag}`
      if (state.pullNotFoundNext) {
        state.pullNotFoundNext = false
        return jsonRes(res, 404, { message: `manifest for ${fullRef} not found: manifest unknown` })
      }
      state.images.set(fullRef, {
        Id: `sha256:pulled${String(++state.imageSeq).padStart(6, '0')}`,
        RepoTags: [fullRef],
        Created: '2026-01-04T00:00:00Z',
        Size: 50_000_000,
        Config: {
          Labels: {
            'molecule.template': 'true',
            'molecule.template-id': tag,
            'molecule.template-project': 'proj-1',
          },
        },
      })
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
      return res.end('{"status":"Pulling"}\n{"status":"Status: Downloaded"}\n')
    }

    const imgMatch = /^\/images\/(.+?)\/(json|tag|push)$/.exec(rawPath)
    if (imgMatch) {
      const ref = decodeURIComponent(imgMatch[1])
      const op = imgMatch[2]
      if (op === 'json' && method === 'GET') {
        const img = state.images.get(ref)
        if (!img) return jsonRes(res, 404, { message: `No such image: ${ref}` })
        return jsonRes(res, 200, img)
      }
      if (op === 'tag' && method === 'POST') {
        const src = state.images.get(ref)
        if (!src) return jsonRes(res, 404, { message: `No such image: ${ref}` })
        const repo = url.searchParams.get('repo') || ''
        const tag = url.searchParams.get('tag') || 'latest'
        const target = `${repo}:${tag}`
        state.images.set(target, { ...src, RepoTags: [target] })
        res.writeHead(201)
        return res.end()
      }
      if (op === 'push' && method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
        if (state.pushErrorNext) {
          state.pushErrorNext = false
          return res.end(
            '{"status":"Pushing"}\n{"errorDetail":{"message":"unauthorized: access denied"},"error":"unauthorized: access denied"}\n',
          )
        }
        return res.end('{"status":"Pushing"}\n{"aux":{"Digest":"sha256:abc"}}\n')
      }
    }

    if (method === 'DELETE' && rawPath.startsWith('/images/')) {
      const ref = decodeURIComponent(rawPath.slice('/images/'.length))
      if (!state.images.has(ref)) return jsonRes(res, 404, { message: `No such image: ${ref}` })
      state.images.delete(ref)
      return jsonRes(res, 200, [{ Untagged: ref }])
    }

    jsonRes(res, 404, { message: `Unhandled stub route: ${method} ${rawPath}` })
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    port,
    state,
    async close() {
      server.closeAllConnections?.()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

async function runDockerMode() {
  // 1. Pure helpers
  const publishPorts = {
    defaults: docker.resolvePublishPorts(undefined),
    deduped: docker.resolvePublishPorts([3000, 3000, 8080]),
    zeroErr: captureSync(() => docker.resolvePublishPorts([0])),
    highErr: captureSync(() => docker.resolvePublishPorts([70000])),
    floatErr: captureSync(() => docker.resolvePublishPorts([3.5])),
  }

  let retryCount = 0
  const retrySuccess = await docker.withTransientRetry(
    async () => {
      retryCount++
      if (retryCount < 3) throw new Error('connect ECONNREFUSED 127.0.0.1:2375')
      return 'recovered'
    },
    { label: 'test-retry', attempts: 3, delayMs: () => 0 },
  )

  let adoptCalls = 0
  const retryAdopted = await docker.withTransientRetry(
    async () => {
      adoptCalls++
      throw new Error('Docker API timeout on POST /containers/create')
    },
    {
      label: 'test-adopt',
      attempts: 3,
      delayMs: () => 0,
      onRetry: async () => 'adopted-id',
    },
  )

  let nonTransientCalls = 0
  const retryNonTransient = await capture(() =>
    docker.withTransientRetry(
      async () => {
        nonTransientCalls++
        throw new Error('Docker API 404: No such image')
      },
      { label: 'test-404', attempts: 3, delayMs: () => 0 },
    ),
  )

  // 2. Production & endpoint guards (save/restore env carefully)
  const savedEnv = {
    NODE_ENV: process.env.NODE_ENV,
    DOCKER_HOST: process.env.DOCKER_HOST,
    MOL_DOCKER_ALLOW_PLAIN_TCP: process.env.MOL_DOCKER_ALLOW_PLAIN_TCP,
    MOL_DOCKER_ALLOW_PUBLIC_BINDS: process.env.MOL_DOCKER_ALLOW_PUBLIC_BINDS,
  }
  let guards
  try {
    process.env.NODE_ENV = 'production'
    delete process.env.MOL_DOCKER_ALLOW_PLAIN_TCP
    delete process.env.MOL_DOCKER_ALLOW_PUBLIC_BINDS
    delete process.env.DOCKER_HOST

    const bridgeProdErr = await capture(() =>
      docker
        .createProvider({ network: 'bridge', host: '127.0.0.1', port: 1 })
        .create({ projectId: 'p1' }),
    )
    const wildcardProdErr = await capture(() =>
      docker
        .createProvider({
          host: '127.0.0.1',
          port: 1,
          publishHostIp: '0.0.0.0',
          network: 'mol-net',
        })
        .create({ projectId: 'p2' }),
    )
    const invalidBindIpErr = await capture(() =>
      docker
        .createProvider({
          host: '127.0.0.1',
          port: 1,
          publishHostIp: 'not-an-ip',
          network: 'mol-net',
        })
        .create({ projectId: 'p3' }),
    )
    process.env.DOCKER_HOST = 'tcp://10.0.0.5:2375'
    const ambientTcpProdErr = await capture(() => docker.createProvider({}).list())

    guards = {
      bridgeProdErr,
      wildcardProdErr,
      invalidBindIpErr,
      ambientTcpProdErr,
    }
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }

  // 3. Full Docker HTTP stub scenarios
  const stub = await startDockerStub()
  try {
    const provider = docker.createProvider({
      host: '127.0.0.1',
      port: stub.port,
      baseImage: 'node:22-slim',
      network: 'mol-test-net',
      labelPrefix: 'molecule',
      publishHostIp: '127.0.0.1',
      templateRepository: 'mol-tpl',
    })

    // Invalid id guards
    const invalidIdGet = await provider.get('../escape')
    const invalidIdDescribe = await provider.describe('../escape')
    const invalidIdDestroy = await capture(() => provider.destroy('../escape'))

    // Volumes
    await provider.createVolume('vol-proj-1')
    await provider.createVolume('vol-proj-1') // 409 idempotent
    const volExistsBefore = await provider.volumeExists('vol-proj-1')
    const volMissing = await provider.volumeExists('vol-none')

    // Missing templateId throws
    const missingTemplateCreate = await capture(() =>
      provider.create({ projectId: 'proj-missing', templateId: 'no-such-tpl' }),
    )

    // Create sandbox
    const sbx = await provider.create({
      projectId: 'proj-1',
      env: { FOO: 'bar' },
      labels: { tier: 'pro' },
      resources: { cpu: 2, memoryMB: 1024 },
      volumeName: 'vol-proj-1',
      volumeMountPath: '/workspace',
      command: ['sleep', 'infinity'],
      restartPolicy: 'unless-stopped',
    })

    const createdPayload = stub.state.createdPayloads[0]
    const networkCreated = stub.state.networkCreatePayloads[0]

    // Volumes listing (attached vs dangling + error safe fallback)
    await provider.createVolume('vol-dangling')
    const volumesNormal = await provider.listVolumes()
    stub.state.danglingQueryFails = true
    const volumesDanglingErr = await provider.listVolumes()
    stub.state.danglingQueryFails = false

    // Describe BEFORE start (NEVER_STARTED -> startedAt: null, status: 'stopped')
    const describedBeforeStart = await provider.describe(sbx.id)
    await sbx.start()

    // Get / Describe / List / Find after start
    const fetched = await provider.get(sbx.id)
    const missingGet = await provider.get('nonexistent-id')
    const errorGet = await capture(() => provider.get('trigger-500'))
    const described = await provider.describe(sbx.id)
    const describedMissing = await provider.describe('nonexistent-id')
    const listed = await provider.list()
    const foundByProject = await provider.find({ projectId: 'proj-1' })
    const foundByLabel = await provider.find({ labels: { tier: 'pro' } })
    const foundByStatusStopped = await provider.find({ statuses: ['stopped'] })

    // Preview URL
    const preview5173 = sbx.getPreviewUrl(5173)
    const preview4000 = sbx.getPreviewUrl(4000)

    // Exec: stdout+stderr mux, 409 auto-start retry, indeterminate -1
    const execMux = await sbx.exec('echo out && echo err >&2')
    stub.state.failFirstExec409For.add(sbx.id)
    const exec409Retry = await sbx.exec('echo after-409')
    const execIndeterminate = await sbx.exec('echo __INDETERMINATE__')

    // File ops
    await sbx.writeFile('/workspace/hello.txt', 'hello docker')
    const readBack = await sbx.readFile('/workspace/hello.txt')
    const readMissing = await capture(() => sbx.readFile('/workspace/nope.txt'))
    const dirEntries = await sbx.readDir('/workspace')
    const dirMissing = await capture(() => sbx.readDir('/missing'))
    await sbx.deleteFile('/workspace/hello.txt')

    // Archive export & import
    const exportedChunks = []
    for await (const chunk of await sbx.exportFiles('/workspace')) {
      exportedChunks.push(Buffer.from(chunk))
    }
    const exportedText = Buffer.concat(exportedChunks).toString('utf8')
    const exportInvalidPath = await capture(() => sbx.exportFiles('relative/path'))
    await sbx.importFiles('/workspace', Readable.from([Buffer.from('IMPORT-TAR')]))
    const importInvalidPath = await capture(() =>
      sbx.importFiles('../escape', Readable.from([Buffer.from('x')])),
    )

    // setResources
    await sbx.setResources({ cpu: 4, memoryMB: 2048 })
    const setResourcesDiskErr = await capture(() => sbx.setResources({ diskMB: 10240 }))

    // Hibernate & resume (CRIU supported)
    const hibCriu = await sbx.hibernate()
    const resCriu = await sbx.resume()

    // Hibernate & resume (CRIU unsupported 501 fallback)
    stub.state.criuUnsupported = true
    const providerNoCriu = docker.createProvider({
      host: '127.0.0.1',
      port: stub.port,
      baseImage: 'node:22-slim',
      network: 'mol-test-net',
      labelPrefix: 'molecule',
    })
    const sbxNoCriu = await providerNoCriu.get(sbx.id)
    const hibFallback = await sbxNoCriu.hibernate()
    const resFallback = await sbxNoCriu.resume()
    stub.state.criuUnsupported = false

    // Passive readOnly (running -> exportFiles available, paused/stopped -> null)
    const readOnlyRunning = await provider.readOnly(sbx.id)
    let readOnlyExportText = null
    if (readOnlyRunning?.exportFiles) {
      const roChunks = []
      for await (const ch of await readOnlyRunning.exportFiles('/workspace'))
        roChunks.push(Buffer.from(ch))
      readOnlyExportText = Buffer.concat(roChunks).toString('utf8')
    }
    await sbx.sleep()
    const readOnlyPaused = await provider.readOnly(sbx.id)
    await sbx.wake()
    await sbx.stop()
    const readOnlyStopped = await provider.readOnly(sbx.id)
    await sbx.start()

    // Templates: commit, get, list, remove (inUse guard), publish/fetch without registry + with registry
    const commitEmptyPathsErr = await capture(() =>
      provider.commitTemplate({ sandboxId: sbx.id, templateId: 'tpl-1', capturePaths: [] }),
    )
    const committed = await provider.commitTemplate({
      sandboxId: sbx.id,
      templateId: 'tpl-1',
      capturePaths: ['/workspace'],
      labels: { kind: 'react' },
    })
    const gotTpl = await provider.getTemplate('tpl-1')
    const gotTplMissing = await provider.getTemplate('tpl-missing')
    const listedTpls = await provider.listTemplates()
    const publishNoRegistryErr = await capture(() => provider.publishTemplate('tpl-1'))
    const fetchNoRegistryErr = await capture(() => provider.fetchTemplate('tpl-1'))

    // Boot a sandbox from tpl-1 so removeTemplate sees inUse
    const sbxFromTpl = await provider.create({ projectId: 'proj-from-tpl', templateId: 'tpl-1' })
    const removeInUseErr = await capture(() => provider.removeTemplate('tpl-1'))
    await provider.destroy(sbxFromTpl.id)
    await provider.removeTemplate('tpl-1')
    const gotTplAfterRemove = await provider.getTemplate('tpl-1')

    // Registry publish/fetch + NDJSON error + 404 fetch
    const regProvider = docker.createProvider({
      host: '127.0.0.1',
      port: stub.port,
      baseImage: 'node:22-slim',
      network: 'mol-test-net',
      labelPrefix: 'molecule',
      templateRepository: 'mol-tpl',
      templateRegistry: 'registry.example.test/org',
    })
    await regProvider.commitTemplate({
      sandboxId: sbx.id,
      templateId: 'tpl-reg',
      capturePaths: ['/workspace'],
    })
    await regProvider.publishTemplate('tpl-reg')
    stub.state.pushErrorNext = true
    const publishStreamErr = await capture(() => regProvider.publishTemplate('tpl-reg'))
    const fetchedRemote = await regProvider.fetchTemplate('tpl-remote')
    stub.state.pullNotFoundNext = true
    const fetchedRemote404 = await regProvider.fetchTemplate('tpl-absent')

    // Capacity over TCP
    const capacityTcp = await provider.capacity()

    // Egress verification (filtered, open-internet, open-host, no-gateway)
    stub.state.egressMode = 'filtered'
    const egressFiltered = await provider.verifyEgress({ timeoutMs: 2000 })
    stub.state.egressMode = 'open-internet'
    const egressOpenInternet = await provider.verifyEgress({ timeoutMs: 2000 })
    stub.state.egressMode = 'open-host'
    const egressOpenHost = await provider.verifyEgress({ timeoutMs: 2000 })
    stub.state.egressMode = 'no-gateway'
    const egressNoGateway = await provider.verifyEgress({ timeoutMs: 2000 })

    // Cleanup
    await provider.destroy(sbx.id)
    await provider.removeVolume('vol-proj-1')
    await provider.removeVolume('vol-dangling')
    const volExistsAfterRemove = await provider.volumeExists('vol-proj-1')

    return {
      providerName: provider.name,
      hostingCapabilities: provider.hostingCapabilities,
      publishPorts,
      retry: {
        retrySuccess,
        retryCount,
        retryAdopted,
        adoptCalls,
        retryNonTransient,
        nonTransientCalls,
      },
      guards,
      invalidIdGet,
      invalidIdDescribe,
      invalidIdDestroy,
      missingTemplateCreate,
      networkCreated: {
        name: networkCreated?.Name,
        driver: networkCreated?.Driver,
        enableIcc: networkCreated?.Options?.['com.docker.network.bridge.enable_icc'],
      },
      createdContainer: {
        image: createdPayload?.body?.Image,
        cmd: createdPayload?.body?.Cmd,
        memory: createdPayload?.body?.HostConfig?.Memory,
        memorySwap: createdPayload?.body?.HostConfig?.MemorySwap,
        nanoCpus: createdPayload?.body?.HostConfig?.NanoCPUs,
        pidsLimit: createdPayload?.body?.HostConfig?.PidsLimit,
        binds: createdPayload?.body?.HostConfig?.Binds,
        restartPolicy: createdPayload?.body?.HostConfig?.RestartPolicy?.Name,
        hasProjectLabel: createdPayload?.body?.Labels?.['molecule.projectId'] === 'proj-1',
        hasTierLabel: createdPayload?.body?.Labels?.['tier'] === 'pro',
      },
      volumes: {
        volExistsBefore,
        volMissing,
        volumesNormal: volumesNormal
          .map((v) => ({ name: v.name, attached: v.attached }))
          .sort((a, b) => a.name.localeCompare(b.name)),
        volumesDanglingErr: volumesDanglingErr
          .map((v) => ({ name: v.name, attached: v.attached }))
          .sort((a, b) => a.name.localeCompare(b.name)),
        volExistsAfterRemove,
      },
      lookup: {
        beforeStartStatus: describedBeforeStart?.status,
        beforeStartStartedAtNull: describedBeforeStart?.startedAt === null,
        fetchedId: fetched?.id,
        fetchedStatus: fetched?.status,
        missingGet,
        errorGet,
        describedStatus: described?.status,
        describedProjectId: described?.projectId,
        describedStartedAtNonNull: described?.startedAt !== null,
        describedHasPorts: Object.keys(described?.ports || {}).length > 0,
        describedMissing,
        listedCount: listed.length,
        foundByProjectCount: foundByProject.length,
        foundByLabelCount: foundByLabel.length,
        foundByStatusStoppedCount: foundByStatusStopped.length,
      },
      preview5173,
      preview4000,
      exec: {
        execMux,
        exec409Retry,
        execIndeterminate,
      },
      files: {
        readBack,
        readMissing,
        dirEntries,
        dirMissing,
      },
      archive: {
        exportedText,
        exportInvalidPath,
        importInvalidPath,
        archivePutCount: stub.state.archivePutCalls.length,
      },
      resources: {
        updatePayload: stub.state.updatePayloads[0]?.body,
        setResourcesDiskErr,
      },
      hibernate: {
        hibCriu,
        resCriu,
        hibFallback,
        resFallback,
      },
      readOnly: {
        runningAvailable: readOnlyRunning !== null,
        readOnlyExportText,
        pausedIsNull: readOnlyPaused === null,
        stoppedIsNull: readOnlyStopped === null,
      },
      templates: {
        commitEmptyPathsErr,
        committedId: committed.id,
        committedRef: committed.ref,
        gotTplId: gotTpl?.id,
        gotTplMissing,
        listedCount: listedTpls.length,
        publishNoRegistryErr,
        fetchNoRegistryErr,
        removeInUseErr,
        gotTplAfterRemove,
        publishStreamErr,
        fetchedRemoteId: fetchedRemote?.id,
        fetchedRemote404,
      },
      capacityTcp: {
        admits: capacityTcp.admits,
        headroomKeys: Object.keys(capacityTcp.headroom || {}),
        hasDetail: typeof capacityTcp.detail === 'string' && capacityTcp.detail.length > 0,
      },
      egress: {
        filtered: egressFiltered.state,
        openInternet: egressOpenInternet.state,
        openHost: egressOpenHost.state,
        noGateway: egressNoGateway.state,
      },
    }
  } finally {
    await stub.close()
  }
}

class FakeNotFoundError extends Error {
  constructor(msg) {
    super(msg)
    this.name = 'SandboxNotFoundError'
  }
}

class FakeFileNotFoundError extends Error {
  constructor(msg) {
    super(msg)
    this.name = 'NotFoundError'
  }
}

class FakeCommandExitError extends Error {
  constructor(result) {
    super(`exit status ${result.exitCode}`)
    this.name = 'CommandExitError'
    this.result = result
  }
}

function makeFakeE2bClient() {
  const state = {
    sandboxes: new Map(),
    volumes: new Map(),
    snapshots: new Map(),
    createCalls: [],
    connectCalls: [],
    networkUpdates: [],
    keepAliveCalls: [],
    ptyResizes: [],
    ptyInputs: [],
    pauseReturnsFalseNext: false,
    omitPauseMethod: false,
    omitPtyModule: false,
    omitUpdateNetwork: false,
    omitDownloadUrl: false,
    egressMode: 'filtered', // 'filtered' | 'open' | 'no-network'
    failNextNetworkUpdate: false,
    sbxSeq: 0,
    volSeq: 0,
    pidSeq: 100,
    readDescriptorSeq: 0,
  }

  function makeHandle(rec) {
    const handle = {
      sandboxId: rec.sandboxId,
      readDescriptor: () => `desc:${rec.sandboxId}:${++state.readDescriptorSeq}`,
      getHost: (port) => `${port}-${rec.sandboxId}.e2b.app`,
      setTimeout: async (ms) => {
        state.keepAliveCalls.push({ id: rec.sandboxId, ms })
      },
      kill: async () => {
        state.sandboxes.delete(rec.sandboxId)
        return true
      },
      isRunning: async () => rec.state === 'running',
      files: {
        async read(filePath, opts) {
          if (!rec.files.has(filePath)) {
            throw new FakeFileNotFoundError(`file not found: ${filePath}`)
          }
          const val = rec.files.get(filePath)
          if (opts?.format === 'bytes') {
            return val instanceof Uint8Array ? val : Buffer.from(val, 'utf8')
          }
          return val instanceof Uint8Array ? Buffer.from(val).toString('utf8') : val
        },
        async write(filePath, data) {
          rec.files.set(
            filePath,
            typeof data === 'string'
              ? data
              : data instanceof Uint8Array
                ? Buffer.from(data)
                : Buffer.from(await data.arrayBuffer()),
          )
        },
        async list(dirPath) {
          if (dirPath === '/missing') throw new FakeFileNotFoundError(`dir not found: ${dirPath}`)
          return [
            { name: 'src', type: 'dir', size: 0 },
            { name: 'index.ts', type: 'file', size: 120 },
          ]
        },
        async remove(filePath) {
          rec.files.delete(filePath)
        },
      },
      commands: {
        async run(cmd, opts) {
          if (opts?.background) {
            const pid = ++state.pidSeq
            // Egress probe commands
            if (cmd.startsWith('curl ') && cmd.includes('%{http_code}')) {
              const isAllow = cmd.includes('registry.npmjs.org')
              const isDenyHost = cmd.includes('example.com')
              const isDenyIp = cmd.includes('1.1.1.1')
              let out = '000'
              if (state.egressMode === 'filtered') {
                out = isAllow ? '200' : '000'
              } else if (state.egressMode === 'open') {
                out = isAllow || isDenyHost ? '200' : '000'
              } else if (isDenyIp) {
                out = '000'
              }
              opts.onStdout?.(out)
              return {
                pid,
                stdout: out,
                stderr: '',
                exitCode: 0,
                wait: async () => ({ stdout: out, stderr: '', exitCode: 0 }),
                sendStdin: async () => {},
                kill: async () => true,
                disconnect: async () => {},
              }
            }
            if (cmd.startsWith('ls -la --time-style=+%s ')) {
              if (cmd.includes('/missing')) {
                const err = "ls: cannot access '/missing/': No such file or directory"
                opts.onStderr?.(err)
                return {
                  pid,
                  stdout: '',
                  stderr: err,
                  exitCode: 2,
                  wait: async () => {
                    throw new FakeCommandExitError({ stdout: '', stderr: err, exitCode: 2 })
                  },
                  sendStdin: async () => {},
                  kill: async () => true,
                  disconnect: async () => {},
                }
              }
              const out =
                [
                  'total 8',
                  'drwxr-xr-x 2 root root 4096 1700000000 .',
                  'drwxr-xr-x 3 root root 4096 1700000000 ..',
                  'drwxr-xr-x 2 root root 4096 1700000001 src',
                  '-rw-r--r-- 1 root root 120 1700000002 index.ts',
                  'lrwxrwxrwx 1 root root 7 1700000003 .claude -> .agents',
                ].join('\n') + '\n'
              opts.onStdout?.(out)
              return {
                pid,
                stdout: out,
                stderr: '',
                exitCode: 0,
                wait: async () => ({ stdout: out, stderr: '', exitCode: 0 }),
                sendStdin: async () => {},
                kill: async () => true,
                disconnect: async () => {},
              }
            }
            if (cmd.includes('__FAIL_EXIT_7__')) {
              opts.onStderr?.('boom\n')
              return {
                pid,
                stdout: '',
                stderr: 'boom\n',
                exitCode: 7,
                wait: async () => {
                  throw new FakeCommandExitError({ stdout: '', stderr: 'boom\n', exitCode: 7 })
                },
                sendStdin: async () => {},
                kill: async () => true,
                disconnect: async () => {},
              }
            }
            if (cmd.includes('__SPAWN_PIPE__')) {
              // Emit early output BEFORE listener attaches (tests backlog replay!)
              opts.onStdout?.('early-out\n')
              opts.onStderr?.('early-err\n')
              const stdinChunks = []
              let resolveWait
              const waitPromise = new Promise((r) => {
                resolveWait = r
              })
              return {
                pid,
                stdout: 'early-out\n',
                stderr: 'early-err\n',
                wait: () => waitPromise,
                sendStdin: async (data) => {
                  const text = typeof data === 'string' ? data : Buffer.from(data).toString('utf8')
                  stdinChunks.push(text)
                  opts.onStdout?.(`echo:${text}`)
                  if (text.includes('QUIT')) {
                    resolveWait({ stdout: '', stderr: '', exitCode: 0 })
                  }
                },
                kill: async () => {
                  resolveWait({ stdout: '', stderr: '', exitCode: 143 })
                  return true
                },
                disconnect: async () => {},
              }
            }
            if (cmd.includes('tar -czf ') || cmd.includes('tar -cz ') || cmd.includes('du -sb ')) {
              // Archive export script: create fake archive bytes at temp path if referenced
              const m = /([/][^\s'"]+\.tar\.gz)/.exec(cmd)
              if (m) rec.files.set(m[1], Buffer.from('E2B-GZIP-TAR-DATA'))
              const out = cmd.includes('du -sb ') ? '17\n' : ''
              opts.onStdout?.(out)
              return {
                pid,
                stdout: out,
                stderr: '',
                exitCode: 0,
                wait: async () => ({ stdout: out, stderr: '', exitCode: 0 }),
                sendStdin: async () => {},
                kill: async () => true,
                disconnect: async () => {},
              }
            }
            if (cmd.includes('readlink ') || cmd.includes('find ')) {
              const out = ''
              return {
                pid,
                stdout: out,
                stderr: '',
                exitCode: 0,
                wait: async () => ({ stdout: out, stderr: '', exitCode: 0 }),
                sendStdin: async () => {},
                kill: async () => true,
                disconnect: async () => {},
              }
            }
            const out = `ok:${cmd}`
            opts.onStdout?.(out)
            return {
              pid,
              stdout: out,
              stderr: '',
              exitCode: 0,
              wait: async () => ({ stdout: out, stderr: '', exitCode: 0 }),
              sendStdin: async () => {},
              kill: async () => true,
              disconnect: async () => {},
            }
          }
          // Non-background fallback
          return { stdout: `fg:${cmd}`, stderr: '', exitCode: 0 }
        },
      },
    }

    if (!state.omitPauseMethod) {
      handle.pause = async () => {
        rec.state = 'paused'
        if (state.pauseReturnsFalseNext) {
          state.pauseReturnsFalseNext = false
          return false
        }
        return true
      }
    }

    if (!state.omitPtyModule) {
      const ptyResolvers = new Map()
      handle.pty = {
        async create(opts) {
          const pid = ++state.pidSeq
          opts.onData(Buffer.from('pty-banner\n'))
          let resolveWait
          const waitPromise = new Promise((r) => {
            resolveWait = r
          })
          ptyResolvers.set(pid, resolveWait)
          return {
            pid,
            wait: () => waitPromise,
            sendStdin: async () => {},
            kill: async () => {
              resolveWait({ stdout: '', stderr: '', exitCode: 0 })
              return true
            },
            disconnect: async () => {},
          }
        },
        async sendInput(pid, data) {
          state.ptyInputs.push({ pid, text: Buffer.from(data).toString('utf8') })
        },
        async resize(pid, size) {
          state.ptyResizes.push({ pid, cols: size.cols, rows: size.rows })
        },
        async kill(pid) {
          const resolveWait = ptyResolvers.get(pid)
          if (resolveWait) {
            ptyResolvers.delete(pid)
            resolveWait({ stdout: '', stderr: '', exitCode: 0 })
          }
          return true
        },
      }
    }

    if (!state.omitUpdateNetwork) {
      handle.updateNetwork = async (opts) => {
        if (state.failNextNetworkUpdate) {
          state.failNextNetworkUpdate = false
          throw new Error('network policy rejected')
        }
        state.networkUpdates.push({ id: rec.sandboxId, opts })
      }
    }

    if (!state.omitDownloadUrl) {
      handle.downloadUrl = async (filePath, opts) => {
        const expSec = Math.floor(Date.now() / 1000) + Math.max(1, opts.useSignatureExpiration - 1)
        return `https://files.e2b.test/download?path=${encodeURIComponent(filePath)}&signature=sig-test&signature_expiration=${expSec}`
      }
    }

    return handle
  }

  const client = {
    async create(templateId, opts) {
      const sandboxId = `e2b-sbx-${++state.sbxSeq}`
      const rawMounts = opts?.volumeMounts
      const volumeMounts = Array.isArray(rawMounts)
        ? rawMounts
        : rawMounts && typeof rawMounts === 'object'
          ? Object.entries(rawMounts).map(([mountPath, name]) => ({
              name: String(name),
              path: mountPath,
            }))
          : []
      const rec = {
        sandboxId,
        templateId,
        name: templateId,
        state: 'running',
        metadata: opts?.metadata || {},
        lifecycle: opts?.lifecycle || { autoResume: false },
        volumeMounts,
        startedAt: '2026-01-05T00:00:00Z',
        endAt: '2026-01-05T01:00:00Z',
        files: new Map(),
      }
      state.sandboxes.set(sandboxId, rec)
      state.createCalls.push({ templateId, opts })
      return makeHandle(rec)
    },
    async connect(sandboxId, opts) {
      state.connectCalls.push({ sandboxId, opts })
      if (sandboxId === 'trigger-500') throw new Error('E2B 503 service unavailable')
      const rec = state.sandboxes.get(sandboxId)
      if (!rec) throw new FakeNotFoundError(`Sandbox ${sandboxId} not found`)
      rec.state = 'running'
      return makeHandle(rec)
    },
    readHandle(serialized) {
      const parts = serialized.split(':')
      const sandboxId = parts[1]
      return {
        sandboxId,
        async readFile(filePath) {
          const rec = state.sandboxes.get(sandboxId)
          if (!rec || !rec.files.has(filePath)) {
            throw new FakeFileNotFoundError(`missing: ${filePath}`)
          }
          const v = rec.files.get(filePath)
          return v instanceof Uint8Array ? v : Buffer.from(v, 'utf8')
        },
      }
    },
    async list() {
      return [...state.sandboxes.values()].map((r) => ({
        sandboxId: r.sandboxId,
        state: r.state,
        name: r.name,
        volumeMounts: r.volumeMounts,
      }))
    },
    async kill(sandboxId) {
      return state.sandboxes.delete(sandboxId)
    },
    async getInfo(sandboxId) {
      if (sandboxId === 'trigger-500') throw new Error('E2B 503 service unavailable')
      const rec = state.sandboxes.get(sandboxId)
      if (!rec) throw new FakeNotFoundError(`Sandbox ${sandboxId} not found`)
      return {
        sandboxId: rec.sandboxId,
        templateId: rec.templateId,
        state: rec.state,
        metadata: rec.metadata,
        lifecycle: rec.lifecycle,
        volumeMounts: rec.volumeMounts,
        startedAt: rec.startedAt,
        endAt: rec.endAt,
      }
    },
    async createVolume(name) {
      const existing = [...state.volumes.values()].find((v) => v.name === name)
      if (existing) throw new Error(`volume ${name} already exists`)
      const vol = { name, volumeId: `vol-${++state.volSeq}` }
      state.volumes.set(vol.volumeId, vol)
      return vol
    },
    async listVolumes() {
      return [...state.volumes.values()]
    },
    async destroyVolume(volumeId) {
      return state.volumes.delete(volumeId)
    },
    async createSnapshot(sandboxId, name) {
      const snapshotId = `team/${name}:latest`
      const snap = { snapshotId, names: [snapshotId] }
      state.snapshots.set(snapshotId, snap)
      return snap
    },
    async listSnapshots(opts) {
      const all = [...state.snapshots.values()]
      if (opts?.name) {
        return all.filter((s) => s.snapshotId.includes(`/${opts.name}:`))
      }
      return all
    },
    async deleteSnapshot(snapshotId) {
      return state.snapshots.delete(snapshotId)
    },
    isNotFound(err) {
      return err instanceof FakeNotFoundError
    },
    isFileNotFound(err) {
      return err instanceof FakeFileNotFoundError
    },
  }

  return { client, state }
}

async function runE2bMode() {
  // 1. Pure exports & guards
  const savedKey = process.env.E2B_API_KEY
  delete process.env.E2B_API_KEY
  let missingKeyErr
  try {
    const pNoKey = e2b.createProvider({}, undefined)
    missingKeyErr = await capture(() => pNoKey.list())
  } finally {
    if (savedKey !== undefined) process.env.E2B_API_KEY = savedKey
  }

  const classify = {
    filtered: e2b.classifyEgressProbe({ allowed: '200', deniedHost: '000', deniedIp: '000' }),
    openHost: e2b.classifyEgressProbe({ allowed: '200', deniedHost: '301', deniedIp: '000' }),
    openIp: e2b.classifyEgressProbe({ allowed: '200', deniedHost: '000', deniedIp: '200' }),
    noNetwork: e2b.classifyEgressProbe({ allowed: '000', deniedHost: '000', deniedIp: '000' }),
    unreadable: e2b.classifyEgressProbe({ allowed: '200', deniedHost: 'garbage', deniedIp: '000' }),
  }

  // 2. Provider with fake SDK client
  const { client, state } = makeFakeE2bClient()
  const store = new Map()
  const provider = e2b.createProvider(
    {
      apiKey: 'e2b_test_key',
      templateId: 'molecule-superset',
      defaultPreviewPort: 5173,
      defaultTimeoutMs: 600_000,
      defaultAllowOut: ['registry.npmjs.org'],
      readHandleStore: {
        get: async (id) => store.get(id) ?? null,
        set: async (id, val) => {
          store.set(id, val)
        },
      },
    },
    client,
  )

  // Volume without mountPath throws
  const volNoMountErr = await capture(() =>
    provider.create({ projectId: 'proj-bad', volumeName: 'vol-a' }),
  )

  // Network policy failure at create cleans up sandbox before rethrowing
  state.failNextNetworkUpdate = true
  const createNetFailErr = await capture(() => provider.create({ projectId: 'proj-netfail' }))
  const sandboxesAfterNetFail = state.sandboxes.size

  // Volumes
  await provider.createVolume('vol-data')
  await provider.createVolume('vol-data') // idempotent
  const volExists = await provider.volumeExists('vol-data')
  const volAbsent = await provider.volumeExists('vol-none')

  // Create with volume + mountPath
  const sbx = await provider.create({
    projectId: 'proj-e2b-1',
    volumeName: 'vol-data',
    volumeMountPath: '/workspace/app',
    env: { MODE: 'test' },
  })
  const volumesWithAttached = await provider.listVolumes()

  // Preview URL
  const previewDefault = sbx.getPreviewUrl()
  const preview4000 = sbx.getPreviewUrl(4000)

  // Describe vs Get vs List
  const describedRunning = await provider.describe(sbx.id)
  const describedMissing = await provider.describe('does-not-exist')
  const described500 = await capture(() => provider.describe('trigger-500'))
  const getMissing = await provider.get('does-not-exist')
  const get500 = await capture(() => provider.get('trigger-500'))
  const listedRunning = await provider.list()

  // Exec: success & non-zero CommandExitError
  const execOk = await sbx.exec('echo hello')
  const execFail = await sbx.exec('echo __FAIL_EXIT_7__')

  // Files: text, binary, dir, missing dir, delete
  await sbx.writeFile('/workspace/app/hi.txt', 'hello e2b')
  const readText = await sbx.readFile('/workspace/app/hi.txt')
  await sbx.writeFileBytes('/workspace/app/bin.dat', new Uint8Array([1, 2, 3, 4]))
  const readBytes = Array.from(await sbx.readFileBytes('/workspace/app/bin.dat'))
  const dirList = await sbx.readDir('/workspace/app')
  const dirMissing = await capture(() => sbx.readDir('/missing'))

  // Passive readOnly (running + autoResume: false)
  const passive = await provider.readOnly(sbx.id)
  const passiveBytes = passive
    ? Buffer.from(await passive.readFileBytes('/workspace/app/hi.txt')).toString('utf8')
    : null
  const passiveMissing = passive
    ? await capture(() => passive.readFileBytes('/workspace/app/missing.txt'))
    : null

  // Spawn (pipe with backlog replay + stdin/stdout + close)
  const proc = await sbx.spawn('echo __SPAWN_PIPE__')
  const pipeOut = []
  const pipeErr = []
  let pipeClosed = false
  const pipeDone = new Promise((resolve) =>
    proc.onClose(() => {
      pipeClosed = true
      resolve()
    }),
  )
  proc.onStdout((d) => pipeOut.push(d))
  proc.onStderr((d) => pipeErr.push(d))
  proc.write('hello\n')
  proc.write('QUIT\n')
  await pipeDone

  // Spawn (PTY + resize + input + kill)
  const ptyProc = await sbx.spawn('bash', { pty: { cols: 80, rows: 24 } })
  const ptyOut = []
  let ptyClosed = false
  const ptyDone = new Promise((resolve) =>
    ptyProc.onClose(() => {
      ptyClosed = true
      resolve()
    }),
  )
  ptyProc.onStdout((d) => ptyOut.push(d))
  await ptyProc.resize({ cols: 120, rows: 40 })
  ptyProc.write('ls\n')
  await ptyProc.kill()
  await ptyDone

  // Spawn PTY when SDK lacks pty throws
  state.omitPtyModule = true
  const sbxNoPty = await provider.get(sbx.id)
  const ptyMissingErr = await capture(() => sbxNoPty.spawn('bash', { pty: { cols: 80, rows: 24 } }))
  state.omitPtyModule = false

  // keepAlive & applyNetwork
  await sbx.keepAlive(900_000)
  await sbx.applyNetwork(['api.github.com'])
  await sbx.applyNetwork([], { open: true })
  await sbx.applyNetwork([]) // empty without open is a no-op

  // Archive export + import + exportArchive
  const expArchiveMissingLimitErr = await capture(() =>
    sbx.exportArchive('/workspace/app', { maxBytes: 1024 * 1024 }),
  )
  const expArchive = await sbx.exportArchive('/workspace/app', {
    maxBytes: 1024 * 1024,
    timeoutMs: 30_000,
  })
  const expArchiveUrl = expArchive.url
  await expArchive.dispose()
  await sbx.importFiles('/workspace/app', Readable.from([Buffer.from('TAR-DATA')]))

  // Hibernate / Resume + already-paused + describe sleeping + readOnly paused returns null
  const hib1 = await sbx.hibernate()
  const describedPaused = await provider.describe(sbx.id)
  const readOnlyPaused = await provider.readOnly(sbx.id)
  const listedWhilePaused = await provider.list()
  state.pauseReturnsFalseNext = true
  const hibAlreadyPaused = await sbx.hibernate()
  const res1 = await sbx.resume()

  // Snapshots (commitTemplate refuses mounted volume path; succeeds on non-mounted path)
  const commitMountedVolErr = await capture(() =>
    provider.commitTemplate({
      sandboxId: sbx.id,
      templateId: 'snap-bad',
      capturePaths: ['/workspace/app/sub'],
    }),
  )
  const committedSnap = await provider.commitTemplate({
    sandboxId: sbx.id,
    templateId: 'snap-clean',
    capturePaths: ['/opt/clean'],
  })
  const gotSnap = await provider.getTemplate('snap-clean')
  const listedSnaps = await provider.listTemplates()
  await provider.removeTemplate('snap-clean')
  const gotSnapAfterDelete = await provider.getTemplate('snap-clean')

  // Verify egress
  state.egressMode = 'filtered'
  const egressFiltered = await provider.verifyEgress()
  state.egressMode = 'open'
  const egressOpen = await provider.verifyEgress()
  state.egressMode = 'no-network'
  const egressNoNet = await provider.verifyEgress()

  // Cleanup
  await sbx.deleteFile('/workspace/app/hi.txt')
  await provider.destroy(sbx.id)
  await provider.removeVolume('vol-data')
  const volExistsAfter = await provider.volumeExists('vol-data')

  return {
    providerName: provider.name,
    hostingCapabilities: provider.hostingCapabilities,
    nonPublicCidrs: e2b.NON_PUBLIC_IPV4_CIDRS,
    missingKeyErr,
    classify,
    volNoMountErr,
    createNetFailErr,
    sandboxesAfterNetFail,
    volumes: {
      volExists,
      volAbsent,
      volumesWithAttached: volumesWithAttached.map((v) => ({ name: v.name, attached: v.attached })),
      volExistsAfter,
    },
    preview: { previewDefault, preview4000 },
    lookup: {
      describedRunningStatus: describedRunning?.status,
      describedRunningProjectId: describedRunning?.projectId,
      describedMissing,
      described500,
      getMissing,
      get500,
      listedRunningCount: listedRunning.length,
      describedPausedStatus: describedPaused?.status,
      listedWhilePausedCount: listedWhilePaused.length,
    },
    exec: { execOk, execFail },
    files: { readText, readBytes, dirList, dirMissing },
    passive: {
      runningAvailable: passive !== null,
      passiveBytes,
      passiveMissing,
      pausedIsNull: readOnlyPaused === null,
    },
    spawn: {
      pipeOut,
      pipeErr,
      pipeClosed,
      ptyOut,
      ptyResizes: state.ptyResizes,
      ptyInputs: state.ptyInputs.map((i) => i.text),
      ptyClosed,
      ptyMissingErr,
    },
    networkUpdates: state.networkUpdates.map((u) => u.opts),
    keepAliveLastMs: state.keepAliveCalls.at(-1)?.ms,
    expArchiveMissingLimitErr,
    expArchiveUrlValid: expArchiveUrl.startsWith('https://files.e2b.test/download?'),
    hibernate: { hib1, hibAlreadyPaused, res1 },
    snapshots: {
      commitMountedVolErr,
      committedSnapId: committedSnap.id,
      committedSnapRef: committedSnap.ref,
      gotSnapId: gotSnap?.id,
      listedSnapsCount: listedSnaps.length,
      gotSnapAfterDelete,
    },
    egress: {
      filtered: egressFiltered.state,
      open: egressOpen.state,
      noNet: egressNoNet.state,
    },
  }
}

const out = input.mode === 'e2b' ? await runE2bMode() : await runDockerMode()
process.stdout.write(`${JSON.stringify(out)}\n`)
