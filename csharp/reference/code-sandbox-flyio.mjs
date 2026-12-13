import { text as readStdin } from 'node:stream/consumers'
import http from 'node:http'
import { Readable } from 'node:stream'
import * as flyio from '@molecule/api-code-sandbox-flyio'
import * as sprites from '@molecule/api-code-sandbox-flyio-sprites'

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

async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  return Buffer.concat(chunks)
}

function makeInMemoryObjectStore(bucket = 'mol-tpl-bucket', prefix = 'molecule-sandbox-templates') {
  const objects = new Map()
  return {
    describe: `memory://${bucket}/${prefix}`,
    bucket,
    prefix,
    objects,
    async list(pfx) {
      const out = []
      for (const [key, entry] of objects.entries()) {
        if (key.startsWith(pfx)) {
          out.push({ key, size: entry.body.length, lastModified: entry.lastModified })
        }
      }
      return out.sort((a, b) => a.key.localeCompare(b.key))
    },
    async head(key) {
      const entry = objects.get(key)
      if (!entry) return null
      return { key, size: entry.body.length, lastModified: entry.lastModified }
    },
    async getText(key) {
      const entry = objects.get(key)
      return entry ? entry.body.toString('utf8') : null
    },
    async putText(key, body) {
      objects.set(key, { body: Buffer.from(body, 'utf8'), lastModified: new Date().toISOString() })
    },
    async remove(keys) {
      for (const k of keys) objects.delete(k)
    },
    async presignPut(key, expires) {
      return `https://s3.stub.test/${bucket}/${encodeURIComponent(key)}?op=put&exp=${expires}`
    },
    async presignGet(key, expires) {
      return `https://s3.stub.test/${bucket}/${encodeURIComponent(key)}?op=get&exp=${expires}`
    },
    async putStream(key, body) {
      const chunks = []
      for await (const chunk of body) chunks.push(Buffer.from(chunk))
      objects.set(key, { body: Buffer.concat(chunks), lastModified: new Date().toISOString() })
    },
  }
}

async function startFlyStub(objectStore) {
  const state = {
    apps: new Map(), // appName -> { name, orgSlug, network, machines: Map, volumes: Map, policies: [], ipAssignments: [] }
    files: new Map(), // `${app}:${machineId}:${path}` -> string
    spools: new Map(), // `${app}:${machineId}:${path}` -> Buffer
    machineSeq: 0,
    volSeq: 0,
    policySeq: 0,
    execCalls: [],
    updateCalls: [],
    ipAssignmentCalls: [],
    policyCreateCalls: [],
    failNextExec412Transient: false,
    failNextExec412Real: false,
    egressMode: 'filtered', // 'filtered' | 'open' | 'drift'
    captureShouldFail: false,
  }

  function jsonRes(res, status, obj) {
    const body = obj === undefined ? '' : JSON.stringify(obj)
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(body)
  }

  function getApp(name) {
    return state.apps.get(name) || null
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const rawPath = url.pathname.replace(/^\/v1/, '')
    const method = req.method || 'GET'
    const bodyBuf = await readBody(req)
    const bodyText = bodyBuf.toString('utf8')
    const bodyJson =
      bodyText.startsWith('{') || bodyText.startsWith('[') ? JSON.parse(bodyText) : null

    // Test source archive endpoints for importFilesFrom
    if (method === 'GET' && rawPath === '/test-archive/ok.tar.gz') {
      const payload = Buffer.from('FAKE-GZIP-ARCHIVE-OK')
      res.writeHead(200, {
        'Content-Type': 'application/gzip',
        'Content-Length': String(payload.length),
      })
      return res.end(payload)
    }
    if (method === 'GET' && rawPath === '/test-archive/too-big.tar.gz') {
      const payload = Buffer.from('FAKE-GZIP-ARCHIVE-TOOBIG')
      res.writeHead(200, {
        'Content-Type': 'application/gzip',
        'Content-Length': String(payload.length),
      })
      return res.end(payload)
    }

    // Apps: list / create
    if (method === 'GET' && rawPath === '/apps') {
      const orgSlug = url.searchParams.get('org_slug')
      const apps = [...state.apps.values()]
        .filter((a) => !orgSlug || a.orgSlug === orgSlug)
        .map((a) => ({
          id: a.name,
          name: a.name,
          network: a.network,
          organization: { slug: a.orgSlug },
        }))
      return jsonRes(res, 200, { total_apps: apps.length, apps })
    }
    if (method === 'POST' && rawPath === '/apps') {
      const name = bodyJson?.name ?? bodyJson?.app_name
      if (state.apps.has(name)) {
        return jsonRes(res, 422, { error: `App ${name} already exists` })
      }
      const app = {
        name,
        orgSlug: bodyJson?.org_slug || 'test-org',
        network: bodyJson?.network || name,
        machines: new Map(),
        volumes: new Map(),
        policies: [],
        ipAssignments: [],
      }
      state.apps.set(name, app)
      return jsonRes(res, 201, { id: name, name, network: app.network })
    }

    // Org machines listing
    const orgMachinesMatch = /^\/orgs\/([^/]+)\/machines$/.exec(rawPath)
    if (method === 'GET' && orgMachinesMatch) {
      const orgSlug = decodeURIComponent(orgMachinesMatch[1])
      const machines = []
      for (const app of state.apps.values()) {
        if (app.orgSlug !== orgSlug) continue
        for (const m of app.machines.values()) {
          if (m.state === 'destroyed') continue
          machines.push({
            id: m.id,
            name: m.name,
            app_name: app.name,
            state: m.state,
            region: m.region,
            instance_id: m.instance_id,
            created_at: m.created_at,
            updated_at: m.updated_at,
            config: m.config,
          })
        }
      }
      return jsonRes(res, 200, { machines, next_cursor: '' })
    }

    // App sub-routes
    const appMatch = /^\/apps\/([^/]+)(?:\/(.*))?$/.exec(rawPath)
    if (appMatch) {
      const appName = decodeURIComponent(appMatch[1])
      const sub = appMatch[2] || ''
      if (appName === 'trigger-500') {
        return jsonRes(res, 500, { error: 'internal server error' })
      }
      const app = getApp(appName)
      if (!app) {
        return jsonRes(res, 404, { error: `App ${appName} not found` })
      }

      if (sub === '' && method === 'GET') {
        return jsonRes(res, 200, {
          id: app.name,
          name: app.name,
          network: app.network,
          organization: { slug: app.orgSlug },
        })
      }
      if (sub === '' && method === 'DELETE') {
        state.apps.delete(appName)
        res.writeHead(202)
        return res.end()
      }

      // Network policies
      if (sub === 'network_policies') {
        if (method === 'GET') {
          if (state.egressMode === 'drift') {
            return jsonRes(res, 200, [
              {
                id: 'pol-drift',
                name: flyio.DEFAULT_EGRESS_POLICY_NAME,
                rules: [
                  {
                    action: 'allow',
                    direction: 'egress',
                    ports: [
                      { protocol: 'tcp', port: 443 },
                      { protocol: 'tcp', port: 9999 },
                    ],
                  },
                ],
              },
            ])
          }
          return jsonRes(res, 200, app.policies)
        }
        if (method === 'POST') {
          const id = bodyJson?.id || `pol-${++state.policySeq}`
          const pol = { id, ...bodyJson }
          const idx = app.policies.findIndex((p) => p.id === id || p.name === pol.name)
          if (idx >= 0) app.policies[idx] = pol
          else app.policies.push(pol)
          state.policyCreateCalls.push({ app: appName, body: bodyJson })
          return jsonRes(res, 200, pol)
        }
      }
      if (sub.startsWith('network_policies/') && method === 'DELETE') {
        const polId = decodeURIComponent(sub.slice('network_policies/'.length))
        app.policies = app.policies.filter((p) => p.id !== polId)
        res.writeHead(204)
        return res.end()
      }

      // IP assignments (Flycast / shared IPv4)
      if (sub === 'ip_assignments') {
        if (method === 'GET') {
          return jsonRes(res, 200, { ips: app.ipAssignments })
        }
        if (method === 'POST') {
          const ip = {
            ip: bodyJson?.type === 'private_v6' ? 'fdaa:0:1::1' : '66.241.124.1',
            type: bodyJson?.type,
            region: bodyJson?.region || 'global',
            network: bodyJson?.network,
          }
          app.ipAssignments.push(ip)
          state.ipAssignmentCalls.push({ app: appName, body: bodyJson })
          return jsonRes(res, 201, ip)
        }
      }
      if (sub.startsWith('ip_assignments/') && method === 'DELETE') {
        const ip = decodeURIComponent(sub.slice('ip_assignments/'.length))
        app.ipAssignments = app.ipAssignments.filter((x) => x.ip !== ip)
        res.writeHead(204)
        return res.end()
      }

      // Volumes
      if (sub === 'volumes') {
        if (method === 'GET') {
          return jsonRes(res, 200, [...app.volumes.values()])
        }
        if (method === 'POST') {
          const id = `vol_${String(++state.volSeq).padStart(6, '0')}`
          const vol = {
            id,
            name: bodyJson?.name,
            state: 'created',
            size_gb: bodyJson?.size_gb || 10,
            region: bodyJson?.region || 'iad',
            attached_machine_id: null,
          }
          app.volumes.set(id, vol)
          return jsonRes(res, 201, vol)
        }
      }
      if (sub.startsWith('volumes/')) {
        const volId = decodeURIComponent(sub.slice('volumes/'.length))
        if (method === 'GET') {
          const v = app.volumes.get(volId)
          if (!v) return jsonRes(res, 404, { error: 'volume not found' })
          return jsonRes(res, 200, v)
        }
        if (method === 'DELETE') {
          app.volumes.delete(volId)
          return jsonRes(res, 200, { id: volId, state: 'destroyed' })
        }
      }

      // Machines
      if (sub === 'machines') {
        if (method === 'GET') {
          return jsonRes(
            res,
            200,
            [...app.machines.values()].filter((m) => m.state !== 'destroyed'),
          )
        }
        if (method === 'POST') {
          const id = `mach${String(++state.machineSeq).padStart(8, '0')}`
          const skipLaunch = Boolean(bodyJson?.skip_launch)
          const machine = {
            id,
            name: bodyJson?.name || id,
            state: skipLaunch ? 'stopped' : 'started',
            region: bodyJson?.region || 'iad',
            instance_id: `inst-${id}-1`,
            created_at: '2026-01-05T00:00:00Z',
            updated_at: '2026-01-05T00:00:01Z',
            config: bodyJson?.config || {},
            events: skipLaunch
              ? [{ type: 'launch', status: 'created', timestamp: 1700000000000 }]
              : [
                  { type: 'launch', status: 'created', timestamp: 1700000000000 },
                  { type: 'start', status: 'started', timestamp: 1700000001000 },
                ],
          }
          for (const mount of machine.config?.mounts || []) {
            const v = app.volumes.get(mount.volume)
            if (v) v.attached_machine_id = id
          }
          app.machines.set(id, machine)
          return jsonRes(res, 200, machine)
        }
      }

      const machMatch = /^machines\/([^/]+)(?:\/(.*))?$/.exec(sub)
      if (machMatch) {
        const machineId = decodeURIComponent(machMatch[1])
        const mSub = machMatch[2] || ''
        if (machineId === 'trigger-500') {
          return jsonRes(res, 500, { error: 'machine backend error' })
        }
        const m = app.machines.get(machineId)
        if (!m) return jsonRes(res, 404, { error: `machine ${machineId} not found` })

        if (mSub === '' && method === 'GET') {
          return jsonRes(res, 200, m)
        }
        if (mSub === '' && method === 'POST') {
          m.config = bodyJson?.config || m.config
          m.state = bodyJson?.skip_launch ? 'stopped' : 'started'
          m.instance_id = `inst-${m.id}-2`
          state.updateCalls.push({ app: appName, machineId, body: bodyJson })
          return jsonRes(res, 200, m)
        }
        if (mSub === '' && method === 'DELETE') {
          m.state = 'destroyed'
          for (const v of app.volumes.values()) {
            if (v.attached_machine_id === m.id) v.attached_machine_id = null
          }
          return jsonRes(res, 200, { ok: true })
        }
        if (mSub === 'start' && method === 'POST') {
          m.state = 'started'
          m.events.push({ type: 'start', status: 'started', timestamp: 1700000002000 })
          return jsonRes(res, 200, { ok: true })
        }
        if (mSub === 'stop' && method === 'POST') {
          m.state = 'stopped'
          return jsonRes(res, 200, { ok: true })
        }
        if (mSub === 'suspend' && method === 'POST') {
          m.state = 'suspended'
          return jsonRes(res, 200, { ok: true })
        }
        if (mSub === 'wait' && method === 'GET') {
          return jsonRes(res, 200, { ok: true })
        }
        if (mSub === 'exec' && method === 'POST') {
          if (state.failNextExec412Transient) {
            state.failNextExec412Transient = false
            return jsonRes(res, 412, { error: 'failed_precondition: exec request failed' })
          }
          if (state.failNextExec412Real) {
            state.failNextExec412Real = false
            return jsonRes(res, 412, { error: 'failed_precondition: invalid state' })
          }
          const cmdArr = Array.isArray(bodyJson?.command) ? bodyJson.command : []
          const rawCmd = cmdArr[0] === 'sh' && cmdArr[1] === '-c' ? cmdArr[2] : cmdArr.join(' ')
          state.execCalls.push({
            app: appName,
            machineId,
            command: cmdArr,
            timeout: bodyJson?.timeout,
          })

          const fileKey = (p) => `${appName}:${machineId}:${p}`

          function evaluatePayload(script) {
            if (script.includes('net.createConnection') || script.includes('net.connect')) {
              const exitCode = state.egressMode === 'open' ? 9 : 0
              return {
                exit_code: exitCode,
                stdout: exitCode === 9 ? 'reached 1.1.1.1:443\n' : '',
                stderr: '',
              }
            }
            if (script.includes('__REJECTION__')) {
              return { exit_code: 0, stdout: '', stderr: 'Rejection([Some("timeout")])' }
            }
            if (script.includes('curl ') && script.includes('?op=put')) {
              if (state.captureShouldFail) {
                return { exit_code: 1, stdout: '', stderr: 'upload failed' }
              }
              const mKey = /https:\/\/s3\.stub\.test\/[^/]+\/([^?'"\s]+)\?op=put/.exec(script)
              if (mKey && objectStore) {
                const decodedKey = decodeURIComponent(mKey[1])
                objectStore.objects.set(decodedKey, {
                  body: Buffer.from('FAKE-FLY-TEMPLATE-TAR-GZ'),
                  lastModified: new Date().toISOString(),
                })
              }
              return { exit_code: 0, stdout: '', stderr: '' }
            }
            if (
              script.includes('curl ') &&
              (script.includes('?op=get') || script.includes('/test-archive/'))
            ) {
              if (script.includes('too-big.tar.gz') || state.nextDirectExtractTooBig) {
                state.nextDirectExtractTooBig = false
                return { exit_code: 65, stdout: '', stderr: 'archive too large' }
              }
              return { exit_code: 0, stdout: '', stderr: '' }
            }
            if (script.includes('__ECHO_BOTH__')) {
              return { exit_code: 0, stdout: 'fly-out\n', stderr: 'fly-err\n' }
            }
            if (script.includes('__ECHO_DETACHED__')) {
              return { exit_code: 0, stdout: 'detached-out\n', stderr: 'detached-err\n' }
            }
            const mCat = /^cat '([^']+)'$/m.exec(script)
            if (mCat) {
              const p = mCat[1]
              if (state.files.has(fileKey(p))) {
                return { exit_code: 0, stdout: state.files.get(fileKey(p)), stderr: '' }
              }
              return { exit_code: 1, stdout: '', stderr: `cat: ${p}: No such file or directory` }
            }
            if (script.includes('base64 -d > ')) {
              const mWrite =
                /printf %s '([^']*)' \| base64 -d > '([^']+)'/.exec(script) ||
                /echo '([^']*)' \| base64 -d > '([^']+)'/.exec(script)
              if (mWrite) {
                state.files.set(
                  fileKey(mWrite[2]),
                  Buffer.from(mWrite[1], 'base64').toString('utf8'),
                )
              }
              return { exit_code: 0, stdout: '', stderr: '' }
            }
            if (script.includes('ls -la --time-style=+%s ')) {
              if (script.includes('/missing')) {
                return {
                  exit_code: 2,
                  stdout: '',
                  stderr: "ls: cannot access '/missing/': No such file or directory",
                }
              }
              const out =
                [
                  'total 8',
                  'drwxr-xr-x 2 root root 4096 1700000000 .',
                  'drwxr-xr-x 3 root root 4096 1700000000 ..',
                  'drwxr-xr-x 2 root root 4096 1700000001 app',
                  '-rw-r--r-- 1 root root 11 1700000002 hello.txt',
                  'lrwxrwxrwx 1 root root 9 1700000003 sym.txt -> hello.txt',
                ].join('\n') + '\n'
              return { exit_code: 0, stdout: out, stderr: '' }
            }
            if (script.includes('rm -rf ')) {
              const mRm = /rm -rf '([^']+)'/.exec(script)
              if (mRm) state.files.delete(fileKey(mRm[1]))
              return { exit_code: 0, stdout: '', stderr: '' }
            }
            return { exit_code: 0, stdout: 'ok\n', stderr: '' }
          }

          // Detached spool write (writeScriptChunked)
          if (rawCmd.includes('/tmp/.mol-exec/') && rawCmd.includes('base64 -d')) {
            const mTrunc = /printf %s '([^']*)' \| base64 -d > (\/tmp\/\.mol-exec\/[^\s;&]+)/.exec(
              rawCmd,
            )
            if (mTrunc) {
              state.spools.set(fileKey(mTrunc[2]), Buffer.from(mTrunc[1], 'base64'))
              return jsonRes(res, 200, { exit_code: 0, stdout: '', stderr: '' })
            }
            const mApp = /printf %s '([^']*)' \| base64 -d >> (\/tmp\/\.mol-exec\/[^\s;&]+)/.exec(
              rawCmd,
            )
            if (mApp) {
              const prev = state.spools.get(fileKey(mApp[2])) || Buffer.alloc(0)
              state.spools.set(
                fileKey(mApp[2]),
                Buffer.concat([prev, Buffer.from(mApp[1], 'base64')]),
              )
              return jsonRes(res, 200, { exit_code: 0, stdout: '', stderr: '' })
            }
          }

          // Detached launcher
          if (rawCmd.includes('nohup sh -c') && rawCmd.includes('mol-exec-done')) {
            const mLaunch =
              /sh (\/tmp\/\.mol-exec\/([a-f0-9]+)\.sh) > (\/tmp\/\.mol-exec\/[a-f0-9]+\.out) 2> (\/tmp\/\.mol-exec\/[a-f0-9]+\.err)/.exec(
                rawCmd,
              )
            if (mLaunch) {
              const scriptBody = (
                state.spools.get(fileKey(mLaunch[1])) || Buffer.alloc(0)
              ).toString('utf8')
              const runId = mLaunch[2]
              const resObj = evaluatePayload(scriptBody)
              const outBuf = Buffer.from(resObj.stdout, 'utf8')
              const errBuf = Buffer.from(resObj.stderr, 'utf8')
              state.spools.set(fileKey(mLaunch[3]), outBuf)
              state.spools.set(fileKey(mLaunch[4]), errBuf)
              return jsonRes(res, 200, {
                exit_code: 0,
                stdout: `${runId}\nmol-exec-done ${resObj.exit_code} ${outBuf.length} ${errBuf.length}\n`,
                stderr: '',
              })
            }
          }

          // Detached spool collector
          const mTail =
            /^tail -c \+(\d+) (\/tmp\/\.mol-exec\/[^\s]+) 2>\/dev\/null \| head -c (\d+) \| base64 -w0$/.exec(
              rawCmd.trim(),
            )
          if (mTail) {
            const offset = Number(mTail[1]) - 1
            const buf = state.spools.get(fileKey(mTail[2])) || Buffer.alloc(0)
            const want = Number(mTail[3])
            const slice = buf.subarray(offset, offset + want)
            return jsonRes(res, 200, { exit_code: 0, stdout: slice.toString('base64'), stderr: '' })
          }

          // Cleanup rm -f /tmp/.mol-exec/...
          if (rawCmd.startsWith('rm -f /tmp/.mol-exec/')) {
            return jsonRes(res, 200, { exit_code: 0, stdout: '', stderr: '' })
          }

          return jsonRes(res, 200, evaluatePayload(rawCmd))
        }
      }
    }

    jsonRes(res, 404, { error: `Unhandled Fly stub route: ${method} ${rawPath}` })
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    state,
    async close() {
      server.closeAllConnections?.()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

async function runFlyioMode() {
  // Make pacer instant
  const savedGap = process.env.FLY_API_MIN_REQUEST_GAP_MS
  process.env.FLY_API_MIN_REQUEST_GAP_MS = '0'
  flyio.resetFlyPacerForTests()

  try {
    // 1. Pure helper contracts
    const ids = {
      encoded: flyio.toSandboxId('my-app', 'mach123'),
      parsedValid: flyio.parseSandboxId('my-app:mach123'),
      parsedNoColon: captureSync(() => flyio.parseSandboxId('invalid')),
      parsedBadApp: captureSync(() => flyio.parseSandboxId('../bad:mach123')),
      namespaceValid: flyio.appNameNamespace('mol-sandbox'),
      appShort: flyio.appNameForProject('mol-sandbox', 'proj_42'),
      appLong: flyio.appNameForProject('mol-sandbox', 'a'.repeat(80)),
      appLongLen: flyio.appNameForProject('mol-sandbox', 'a'.repeat(80)).length,
      appBadPrefix: captureSync(() => flyio.appNameNamespace('!!!')),
      states: {
        started: flyio.mapMachineState('started'),
        suspended: flyio.mapMachineState('suspended'),
        stopped: flyio.mapMachineState('stopped'),
        created: flyio.mapMachineState('created'),
        starting: flyio.mapMachineState('starting'),
        failed: flyio.mapMachineState('failed'),
        unknown: flyio.mapMachineState('weird'),
      },
      isFailed: {
        failed: flyio.isFailedState('failed'),
        launchFailed: flyio.isFailedState('launch_failed'),
        stopped: flyio.isFailedState('stopped'),
      },
    }

    const utilities = {
      quoted: flyio.shellQuote("it's a test"),
      envExports: flyio.renderEnvExports({ GOOD_KEY: "a'b", NUM_1: '42' }),
      envExportsBadKey: captureSync(() => flyio.renderEnvExports({ 'bad-key': 'x' })),
      normUrlNoPath: flyio.normalizeApiUrl('https://api.machines.dev'),
      normUrlWithV1: flyio.normalizeApiUrl('https://api.machines.dev/v1/'),
      normUrlInternal: flyio.normalizeApiUrl('http://_api.internal:4280'),
      retryable: {
        s429: flyio.isRetryableStatus(429),
        s500: flyio.isRetryableStatus(500),
        s503: flyio.isRetryableStatus(503),
        s404: flyio.isRetryableStatus(404),
        s412: flyio.isRetryableStatus(412),
      },
      retryDelay: {
        headerSeconds: flyio.retryDelayMs(0, '5', () => 0),
        headerZero: flyio.retryDelayMs(0, '0', () => 0),
        backoff0: flyio.retryDelayMs(0, null, () => 0),
        backoff1: flyio.retryDelayMs(1, null, () => 0),
      },
      execPrecondition: {
        transientDropped: flyio.isTransientExecPrecondition(
          new flyio.FlyApiError('POST', '/exec', 412, 'failed_precondition: exec request failed'),
        ),
        notRunningWarm: flyio.isTransientExecPrecondition(
          new flyio.FlyApiError('POST', '/exec', 412, 'failed_precondition: machine not running'),
          'started',
        ),
        notRunningCold: flyio.isTransientExecPrecondition(
          new flyio.FlyApiError('POST', '/exec', 412, 'failed_precondition: machine not running'),
          'stopped',
        ),
        warmingStarted: flyio.isMachineWarmingUp('started'),
        warmingStopped: flyio.isMachineWarmingUp('stopped'),
      },
      toExecResultNormal: flyio.toExecResult({ exit_code: 0, stdout: 'hi', stderr: '' }),
      toExecResultRejection: flyio.toExecResult({
        exit_code: 0,
        stdout: '',
        stderr: 'Rejection([Some("err")])',
      }),
      buildScriptWithCwdAndEnv: flyio.buildScript('echo hi', {
        cwd: '/workspace/app',
        env: { K: 'v' },
      }),
    }

    const flycast = {
      host: flyio.flycastHost('db-app'),
      parsed: flyio.parsePrivateServices('db-app:5432, db-app:5432, redis-app:6379'),
      parsedBad: captureSync(() => flyio.parsePrivateServices('bad-entry')),
      mergedPorts: flyio.mergeEgressPorts(
        [{ protocol: 'tcp', port: 443 }],
        [
          { app: 'db-app', port: 5432 },
          { app: 'web', port: 443 },
        ],
      ),
      encodedRoutes: flyio.encodePrivateRoutes({ 'db-app': 'fdaa::1', 'redis-app': 'fdaa::2' }),
      decodedRoutes: flyio.decodePrivateRoutes(
        flyio.encodePrivateRoutes({ 'db-app': 'fdaa::1', 'redis-app': 'fdaa::2' }),
      ),
      assertEnvAllowed: captureSync(() =>
        flyio.assertPrivateRoutesForEnv({ DATABASE_URL: 'postgres://db-app.flycast:5432/app' }, [
          { app: 'db-app', port: 5432 },
        ]),
      ),
      assertEnvUndeclared: captureSync(() =>
        flyio.assertPrivateRoutesForEnv(
          { DATABASE_URL: 'postgres://secret-app.flycast:5432/app' },
          [{ app: 'db-app', port: 5432 }],
        ),
      ),
      assertEnvPortMismatch: captureSync(() =>
        flyio.assertPrivateRoutesForEnv({ DATABASE_URL: 'postgres://db-app.flycast:9999/app' }, [
          { app: 'db-app', port: 5432 },
        ]),
      ),
    }

    const egressHelpers = {
      targetsParsed: flyio.parseEgressProbeTargets('1.1.1.1:443,[2606:4700:4700::1111]:443'),
      targetsFormatted: flyio.formatEgressProbeTarget({ host: '2606:4700:4700::1111', port: 443 }),
      portsParsed: flyio.parseEgressAllowedPorts('tcp:443, udp:53, tcp:443'),
      unexpectedPorts: flyio.unexpectedPolicyPorts(
        [
          { protocol: 'tcp', port: 443 },
          { protocol: 'tcp', port: 8080 },
        ],
        [{ protocol: 'tcp', port: 443 }],
      ),
      verdictBlocked: flyio.verdictForProbeExit(0, {
        app: 'mol-probe',
        policyPorts: [{ protocol: 'tcp', port: 443 }],
        appliedPolicyPorts: [{ protocol: 'tcp', port: 443 }],
        targets: [{ host: '1.1.1.1', port: 443 }],
      }).state,
      verdictOpen: flyio.verdictForProbeExit(9, {
        app: 'mol-probe',
        policyPorts: [{ protocol: 'tcp', port: 443 }],
        appliedPolicyPorts: [{ protocol: 'tcp', port: 443 }],
        targets: [{ host: '1.1.1.1', port: 443 }],
      }).state,
      verdictDrift: flyio.verdictForProbeExit(0, {
        app: 'mol-probe',
        policyPorts: [{ protocol: 'tcp', port: 443 }],
        appliedPolicyPorts: [
          { protocol: 'tcp', port: 443 },
          { protocol: 'tcp', port: 9999 },
        ],
        targets: [{ host: '1.1.1.1', port: 443 }],
      }).state,
    }

    // 2. Guards: no token, shared app in production
    const savedEnv = {
      NODE_ENV: process.env.NODE_ENV,
      FLY_API_TOKEN: process.env.FLY_API_TOKEN,
      FLY_ACCESS_TOKEN: process.env.FLY_ACCESS_TOKEN,
    }
    let guards
    try {
      delete process.env.FLY_API_TOKEN
      delete process.env.FLY_ACCESS_TOKEN
      const noTokenErr = await capture(() =>
        flyio.createProvider({ apiUrl: 'http://127.0.0.1:1/v1', orgSlug: 'test-org' }).list('u1'),
      )
      process.env.NODE_ENV = 'production'
      const sharedAppProdErr = await capture(() =>
        flyio
          .createProvider({
            apiToken: 'tok',
            apiUrl: 'http://127.0.0.1:1/v1',
            orgSlug: 'test-org',
            appPerProject: false,
            appName: 'shared-app',
          })
          .create({ projectId: 'p1' }),
      )
      guards = { noTokenErr, sharedAppProdErr }
    } finally {
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }

    // 3. Full provider lifecycle against local Fly Machines HTTP stub
    const store = makeInMemoryObjectStore()
    const stub = await startFlyStub(store)
    try {
      const apiClient = new flyio.FlyApiClient({
        token: () => 'fly-test-token',
        baseUrl: stub.baseUrl,
        sleep: async () => {},
      })
      const provider = flyio.createProvider(
        {
          apiToken: 'fly-test-token',
          apiUrl: stub.baseUrl,
          orgSlug: 'test-org',
          region: 'iad',
          appPrefix: 'mol-sbx',
          baseImage: 'registry.fly.io/molecule-sandbox:latest',
          egressAllowedPorts: [{ protocol: 'tcp', port: 443 }],
          egressProbeTargets: ['1.1.1.1:443'],
          autostop: 'off',
          assignSharedIpv4: true,
          privateServices: [{ app: 'shared-db', port: 5432 }],
        },
        apiClient,
        store,
      )

      // Pre-create target shared-db app so Flycast IP assignment works
      stub.state.apps.set('shared-db', {
        name: 'shared-db',
        orgSlug: 'test-org',
        network: 'default',
        machines: new Map(),
        volumes: new Map(),
        policies: [],
        ipAssignments: [],
      })

      // Missing templateId throws
      const missingTemplateErr = await capture(() =>
        provider.create({ projectId: 'proj-bad-tpl', templateId: 'missing-tpl' }),
      )

      // Undeclared flycast host in env throws
      const undeclaredFlycastErr = await capture(() =>
        provider.create({
          projectId: 'proj-bad-env',
          env: { DATABASE_URL: 'postgres://evil-app.flycast:5432/db' },
        }),
      )

      // Create sandbox (per-project app + 6PN + egress policy + Flycast + volume + machine)
      const sbx = await provider.create({
        projectId: 'proj-fly-1',
        volumeName: 'mol_data',
        volumeMountPath: '/workspace',
        resources: { cpu: 2, memoryMB: 2048, diskMB: 12000 },
        env: { DATABASE_URL: 'postgres://shared-db.flycast:5432/app', APP_MODE: 'dev' },
        labels: { plan: 'pro' },
      })

      // Lookup: get / list / find
      const fetched = await provider.get(sbx.id)
      const getMissing = await provider.get('no-such-app:mach0001')
      const getMalformed = await provider.get('not-a-sandbox-id')
      const get500 = await capture(() => provider.get('trigger-500:mach0001'))
      const listed = await provider.list('u1')
      const foundAll = await provider.find({ projectId: 'proj-fly-1' })
      const foundByLabel = await provider.find({ labels: { plan: 'pro' } })

      // Preview URL
      const previewUrl = sbx.getPreviewUrl(5173)

      // Lifecycle: sleep (suspend) / wake / stop / start
      await sbx.sleep()
      const afterSleep = await provider.get(sbx.id)
      await sbx.wake()
      const afterWake = await provider.get(sbx.id)
      await sbx.stop()
      const afterStop = await provider.get(sbx.id)
      await sbx.start()

      // setIdleAction & activate
      await sbx.setIdleAction('off') // no-op (already off)
      const updatesAfterNoop = stub.state.updateCalls.length
      await sbx.setIdleAction('suspend') // updates running machine
      const updatesAfterChange = stub.state.updateCalls.length
      const activateEmptyCmdErr = await capture(() => provider.activate(sbx.id, { command: [] }))
      await provider.activate(sbx.id, { command: ['node', 'server.js'], idleAction: 'off' })

      // Exec: direct normal, detached (>55s), Rejection -> -1, transient 412 retry, real 412 annotated with machine state
      const execNormal = await sbx.exec('echo __ECHO_BOTH__', { timeout: 10_000 })
      const execDetached = await sbx.exec('echo __ECHO_DETACHED__', { timeout: 120_000 })
      const execRejection = await sbx.exec('echo __REJECTION__', { timeout: 10_000 })
      stub.state.failNextExec412Transient = true
      const exec412Retried = await sbx.exec('echo after-412', { timeout: 10_000 })
      stub.state.failNextExec412Real = true
      const exec412RealErr = await capture(() => sbx.exec('echo real-412', { timeout: 10_000 }))

      // Files
      await sbx.writeFile('/workspace/hello.txt', 'hello flyio')
      const readBack = await sbx.readFile('/workspace/hello.txt')
      const readMissing = await capture(() => sbx.readFile('/workspace/nope.txt'))
      const dirList = await sbx.readDir('/workspace')
      const dirMissing = await capture(() => sbx.readDir('/missing'))
      await sbx.deleteFile('/workspace/hello.txt')

      // importFiles (chunked) & importFilesFrom (direct + relay fallback + size limit)
      await sbx.importFiles('/workspace', Readable.from([Buffer.from('TAR-BYTES')]))
      const directImportNoExport = await sbx.importFilesFrom(
        '/workspace',
        { id: 'src-no-export' },
        '/workspace',
        { maxBytes: 1024 * 1024, timeoutMs: 30_000 },
      )
      const makeSourceSandbox = (archivePath) => ({
        id: 'src-e2b',
        exportArchive: async (_srcPath, opts) => ({
          url: `http://127.0.0.1:${stub.port}/v1${archivePath}`,
          expiresAt: Date.now() + Math.min(opts.timeoutMs, 25_000),
          dispose: async () => {},
        }),
      })
      const directImportOk = await sbx.importFilesFrom(
        '/workspace',
        makeSourceSandbox('/test-archive/ok.tar.gz'),
        '/workspace',
        { maxBytes: 1024 * 1024, timeoutMs: 30_000 },
      )
      stub.state.nextDirectExtractTooBig = true
      const directImportTooBig = await capture(() =>
        sbx.importFilesFrom(
          '/workspace',
          makeSourceSandbox('/test-archive/too-big.tar.gz'),
          '/workspace',
          { maxBytes: 1024 * 1024, timeoutMs: 30_000 },
        ),
      )

      // Templates: commit (empty paths throws), get, list, lease blocks remove, delete when free
      const commitEmptyErr = await capture(() =>
        provider.commitTemplate({ sandboxId: sbx.id, templateId: 'tpl-empty', capturePaths: [] }),
      )
      const committed = await provider.commitTemplate({
        sandboxId: sbx.id,
        templateId: 'tpl-fly-1',
        capturePaths: ['/workspace'],
        labels: { stack: 'node' },
      })
      const gotTpl = await provider.getTemplate('tpl-fly-1')
      const gotTplMissing = await provider.getTemplate('tpl-nope')
      const listedTpls = await provider.listTemplates()

      // Pin with a live lease -> removeTemplate refuses, then release & remove succeeds
      const leaseCtx = { store, transferTimeoutMs: 60_000 }
      const lease = await flyio.acquireRestoreLease(leaseCtx, 'tpl-fly-1', 'lease-1')
      const removeLeasedErr = await capture(() => provider.removeTemplate('tpl-fly-1'))
      await flyio.releaseRestoreLease(leaseCtx, lease)
      await provider.removeTemplate('tpl-fly-1')
      const gotTplAfterRemove = await provider.getTemplate('tpl-fly-1')

      // Verify egress (filtered, open, drift)
      stub.state.egressMode = 'filtered'
      const egressFiltered = await provider.verifyEgress()
      stub.state.egressMode = 'open'
      const egressOpen = await provider.verifyEgress()
      stub.state.egressMode = 'drift'
      const egressDrift = await provider.verifyEgress()
      stub.state.egressMode = 'filtered'

      // Destroy: without signal throws; with AbortSignal succeeds
      const destroyNoSignalErr = await capture(() => provider.destroy(sbx.id))
      await provider.destroy(sbx.id, new AbortController().signal)
      const afterDestroy = await provider.get(sbx.id)

      // Provider without template store throws on getTemplate
      const noStoreProvider = flyio.createProvider(
        {
          apiToken: 'fly-test-token',
          apiUrl: stub.baseUrl,
          orgSlug: 'test-org',
        },
        undefined,
        null,
      )
      const noStoreErr = await capture(() => noStoreProvider.getTemplate('any'))

      return {
        providerName: provider.name,
        hostingCapabilities: provider.hostingCapabilities,
        defaultIdleAction: provider.defaultIdleAction,
        ids,
        utilities,
        flycast,
        egressHelpers,
        guards,
        missingTemplateErr,
        undeclaredFlycastErr,
        sandboxId: sbx.id,
        lookup: {
          fetchedStatus: fetched?.status,
          getMissing,
          getMalformed,
          get500,
          listedCount: listed.length,
          foundAllCount: foundAll.length,
          foundByLabelCount: foundByLabel.length,
          firstStartedAtNonNull: foundAll[0]?.startedAt !== null,
        },
        previewUrl,
        lifecycle: {
          afterSleepStatus: afterSleep?.status,
          afterWakeStatus: afterWake?.status,
          afterStopStatus: afterStop?.status,
          updatesAfterNoop,
          updatesAfterChange,
          activateEmptyCmdErr,
          destroyNoSignalErr,
          afterDestroy,
        },
        exec: {
          execNormal,
          execDetached,
          execRejection,
          exec412Retried,
          exec412RealErr,
        },
        files: {
          readBack,
          readMissing,
          dirList,
          dirMissing,
        },
        directImport: {
          directImportNoExport,
          directImportOk,
          directImportTooBig,
        },
        templates: {
          commitEmptyErr,
          committedId: committed.id,
          committedRef: committed.ref,
          gotTplId: gotTpl?.id,
          gotTplMissing,
          listedTplsCount: listedTpls.length,
          removeLeasedErr,
          gotTplAfterRemove,
          noStoreErr,
        },
        egress: {
          filtered: egressFiltered.state,
          open: egressOpen.state,
          drift: egressDrift.state,
        },
        policyCreateCount: stub.state.policyCreateCalls.length,
        ipAssignmentCount: stub.state.ipAssignmentCalls.length,
      }
    } finally {
      await stub.close()
    }
  } finally {
    if (savedGap === undefined) delete process.env.FLY_API_MIN_REQUEST_GAP_MS
    else process.env.FLY_API_MIN_REQUEST_GAP_MS = savedGap
    flyio.resetFlyPacerForTests()
  }
}

function makeFakeSpritesClient() {
  const state = {
    sprites: new Map(),
    createCalls: [],
    policyUpdates: [],
    resourceUpdates: [],
    serviceCalls: [],
    egressMode: 'filtered', // 'filtered' | 'open' | 'both-failed' | 'exec-error'
    createConflictOnceFor: new Set(),
    serviceReadbackMismatch: false,
  }

  function makeSpriteHandle(rec) {
    return {
      get name() {
        return rec.name
      },
      get url() {
        return rec.url
      },
      get status() {
        return rec.status
      },
      async execFile(file, args, options) {
        rec.execCalls.push({ file, args, options })
        const cmd = file === 'sh' && args[0] === '-c' ? args[1] : `${file} ${args.join(' ')}`

        if (cmd.includes('curl -sI ')) {
          if (state.egressMode === 'exec-error') {
            throw new Error('sprite exec transport failed')
          }
          const isCanary = cmd.includes('example.com')
          let out = 'BLOCKED\n'
          if (state.egressMode === 'filtered') {
            out = isCanary ? 'BLOCKED\n' : 'OK\n'
          } else if (state.egressMode === 'open') {
            out = 'OK\n'
          } else if (state.egressMode === 'both-failed') {
            out = 'BLOCKED\n'
          }
          return { stdout: out, stderr: '', exitCode: 0 }
        }
        if (cmd.includes('mkdir -p /etc/mol')) {
          const matches = cmd.matchAll(/printf %s '([^']*)' \| base64 -d > ([^\s&]+)/g)
          for (const m of matches) {
            rec.files.set(m[2], Buffer.from(m[1], 'base64').toString('utf8'))
          }
          return { stdout: '', stderr: '', exitCode: 0 }
        }
        if (cmd.includes('__EXIT_3__')) {
          const err = new Error('Command exited with code 3')
          err.name = 'ExecError'
          err.result = { stdout: 'partial', stderr: 'failed', exitCode: 3 }
          throw err
        }
        if (cmd.includes('tar ') && cmd.includes('mol-import-')) {
          rec.tarExtracts.push(cmd)
          return { stdout: '', stderr: '', exitCode: 0 }
        }
        return { stdout: `ran:${cmd}`, stderr: '', exitCode: 0 }
      },
      filesystem() {
        return {
          async readFile(filePath) {
            if (!rec.files.has(filePath)) {
              const err = new Error(`ENOENT: ${filePath}`)
              err.code = 'ENOENT'
              throw err
            }
            const v = rec.files.get(filePath)
            return Buffer.isBuffer(v) ? v.toString('utf8') : String(v)
          },
          async writeFile(filePath, data) {
            rec.files.set(filePath, typeof data === 'string' ? data : Buffer.from(data))
          },
          async readdir(dirPath) {
            if (dirPath === '/missing') {
              const err = new Error(`ENOENT: no such directory ${dirPath}`)
              err.code = 'ENOENT'
              throw err
            }
            return [
              { name: 'src', isDirectory: () => true },
              { name: 'README.md', isDirectory: () => false },
            ]
          },
          async rm(filePath) {
            rec.files.delete(filePath)
          },
        }
      },
      async updateNetworkPolicy(policy) {
        rec.networkPolicy = policy
        state.policyUpdates.push({ name: rec.name, policy })
      },
      async updateResourcesPolicy(policy) {
        rec.resourcesPolicy = policy
        state.resourceUpdates.push({ name: rec.name, policy })
      },
      async getService(serviceName) {
        const svc = rec.services.get(serviceName)
        if (!svc) {
          const err = new Error(`service ${serviceName} not found`)
          err.status = 404
          throw err
        }
        return svc
      },
      async createService(serviceName, config) {
        state.serviceCalls.push({ op: 'create', name: rec.name, serviceName, config })
        const stored = state.serviceReadbackMismatch
          ? { ...config, cmd: '/bin/wrong', name: serviceName }
          : { ...config, name: serviceName }
        rec.services.set(serviceName, stored)
        return (async function* () {
          yield { type: 'started', name: serviceName }
        })()
      },
      async stopService(serviceName) {
        state.serviceCalls.push({ op: 'stop', name: rec.name, serviceName })
        return { stopped: true }
      },
      async deleteService(serviceName) {
        state.serviceCalls.push({ op: 'delete', name: rec.name, serviceName })
        rec.services.delete(serviceName)
      },
    }
  }

  const client = {
    sprite(name) {
      let rec = state.sprites.get(name)
      if (!rec) {
        rec = {
          name,
          url: `https://${name}.sprites.app`,
          status: 'running',
          files: new Map(),
          services: new Map(),
          execCalls: [],
          tarExtracts: [],
        }
        state.sprites.set(name, rec)
      }
      return makeSpriteHandle(rec)
    },
    async createSprite(name, options) {
      state.createCalls.push({ name, options })
      if (state.createConflictOnceFor.has(name)) {
        state.createConflictOnceFor.delete(name)
        throw new Error(`sprite "${name}" already exists`)
      }
      const rec = {
        name,
        url: `https://${name}.sprites.app`,
        status: 'running',
        options,
        files: new Map(),
        services: new Map(),
        execCalls: [],
        tarExtracts: [],
      }
      state.sprites.set(name, rec)
      return makeSpriteHandle(rec)
    },
    async getSprite(name) {
      if (name === 'trigger-500') {
        const err = new Error('Sprites API 500 internal error')
        err.status = 500
        throw err
      }
      const rec = state.sprites.get(name)
      if (!rec) {
        const err = new Error(`404 sprite ${name} not found`)
        err.status = 404
        throw err
      }
      return makeSpriteHandle(rec)
    },
    async listSprites(options) {
      const prefix = options?.prefix || ''
      const all = [...state.sprites.values()]
        .filter((s) => s.name.startsWith(prefix))
        .sort((a, b) => a.name.localeCompare(b.name))
      const offset = options?.continuationToken ? Number(options.continuationToken) : 0
      const page = all.slice(offset, offset + 1)
      const next = offset + 1 < all.length ? String(offset + 1) : undefined
      return {
        sprites: page.map((s) => ({ name: s.name, status: s.status })),
        hasMore: Boolean(next),
        nextContinuationToken: next,
      }
    },
    async deleteSprite(name) {
      if (!state.sprites.has(name)) {
        const err = new Error(`404 sprite ${name} not found`)
        err.status = 404
        throw err
      }
      state.sprites.delete(name)
    },
  }

  return { client, state }
}

async function runSpritesMode() {
  // 1. Pure helpers & constants
  const helpers = {
    shimPath: sprites.SPRITES_ACCESS_SHIM_PATH,
    shimHasAccessSync: sprites.SPRITES_ACCESS_SHIM_SOURCE.includes('accessSync'),
    shimHasEacces: sprites.SPRITES_ACCESS_SHIM_SOURCE.includes('EACCES'),
    nameShort: sprites.spriteNameFor('mol-', 'proj_123'),
    nameLong: sprites.spriteNameFor('mol-', 'Very_Long_Project_Identifier_' + 'x'.repeat(60)),
    nameLongLen: sprites.spriteNameFor('mol-', 'Very_Long_Project_Identifier_' + 'x'.repeat(60))
      .length,
    nameInvalidPrefix: captureSync(() => sprites.spriteNameFor('!!!', 'proj-1')),
    statusMap: {
      running: sprites.mapSpriteStatus('running'),
      warm: sprites.mapSpriteStatus('warm'),
      cold: sprites.mapSpriteStatus('cold'),
      booting: sprites.mapSpriteStatus('booting'),
      undef: sprites.mapSpriteStatus(undefined),
    },
    platformEnvPlain: sprites.renderPlatformEnv({ FOO: "bar'baz" }),
    platformEnvWithNodeOpts: sprites.renderPlatformEnv({
      NODE_OPTIONS: '--max-old-space-size=1024',
      VITE_ALLOWED_HOSTS: '.custom.dev',
    }),
    platformEnvBadKey: captureSync(() => sprites.renderPlatformEnv({ 'BAD-KEY': '1' })),
  }

  // 2. Missing token guard
  const savedToken = process.env.SPRITE_TOKEN
  delete process.env.SPRITE_TOKEN
  let missingTokenErr
  try {
    missingTokenErr = await capture(() => sprites.createProvider({}).list('u1'))
  } finally {
    if (savedToken !== undefined) process.env.SPRITE_TOKEN = savedToken
  }

  // 3. Full provider with fake SpritesClientLike
  const { client, state } = makeFakeSpritesClient()
  const provider = sprites.createProvider(
    {
      token: 'spr_test_token',
      namePrefix: 'mol-',
      urlAuth: 'public',
      defaultNetworkRules: [{ domain: 'registry.npmjs.org', action: 'allow' }],
      extraViteAllowedHosts: ['.preview.test'],
      egressPropagationMs: 0,
    },
    client,
  )

  // templateId throws
  const templateIdErr = await capture(() =>
    provider.create({ projectId: 'proj-tpl', templateId: 'any-tpl' }),
  )

  // Create sprite (writes access shim + /etc/mol/env + network policy)
  const sbx1 = await provider.create({
    projectId: 'proj-s1',
    resources: { cpu: 2, memoryMB: 2048, diskMB: 10240 },
    env: { APP_NAME: 'widgets', NODE_OPTIONS: '--max-old-space-size=512' },
  })
  const rec1 = state.sprites.get(sbx1.id)
  const shimWritten =
    rec1.files.get(sprites.SPRITES_ACCESS_SHIM_PATH) === sprites.SPRITES_ACCESS_SHIM_SOURCE
  const envWritten = String(rec1.files.get('/etc/mol/env') || '')

  // Adoption on "already exists"
  const sbx2Name = sprites.spriteNameFor('mol-', 'proj-s2')
  state.sprites.set(sbx2Name, {
    name: sbx2Name,
    url: `https://${sbx2Name}.sprites.app`,
    status: 'warm',
    files: new Map(),
    services: new Map(),
    execCalls: [],
    tarExtracts: [],
  })
  state.createConflictOnceFor.add(sbx2Name)
  const sbx2 = await provider.create({ projectId: 'proj-s2' })

  // Lookup: get (running / warm / cold / 404 / 500), paginated list
  const got1 = await provider.get(sbx1.id)
  state.sprites.get(sbx2.id).status = 'warm'
  const got2Warm = await provider.get(sbx2.id)
  state.sprites.get(sbx2.id).status = 'cold'
  const got2Cold = await provider.get(sbx2.id)
  const gotMissing = await provider.get('mol-missing')
  const got500 = await capture(() => provider.get('trigger-500'))
  const listed = await provider.list('u1')

  // No-ops & previewUrl & onFileChange
  await sbx1.start()
  await sbx1.stop()
  await sbx1.sleep()
  await sbx1.wake()
  const previewUrl = sbx1.getPreviewUrl(5173)
  const unsub = sbx1.onFileChange(() => {})
  unsub()

  // Exec: normal & ExecError unwrapped
  const execOk = await sbx1.exec('echo hello', {
    cwd: '/workspace',
    env: { K: 'V' },
    timeout: 5000,
  })
  const execErr3 = await sbx1.exec('echo __EXIT_3__')

  // Files
  await sbx1.writeFile('/workspace/a.txt', 'hello sprite')
  const readBack = await sbx1.readFile('/workspace/a.txt')
  const dirList = await sbx1.readDir('/workspace')
  const dirMissing = await capture(() => sbx1.readDir('/missing'))
  await sbx1.deleteFile('/workspace/a.txt')

  // importFiles
  await sbx1.importFiles('/workspace', Readable.from([Buffer.from('SPRITE-TAR-GZ')]))

  // setResources (memory ok; cpu/disk throw)
  await sbx1.setResources({ memoryMB: 4096 })
  const setCpuErr = await capture(() => sbx1.setResources({ cpu: 4 }))
  const setDiskErr = await capture(() => sbx1.setResources({ diskMB: 20480 }))

  // ensureService: create, no-op matching, recreate on change, mismatch error
  const rawSprite = client.sprite(sbx1.id)
  await sprites.ensureService(rawSprite, {
    name: 'dev',
    cmd: 'npm',
    args: ['run', 'dev'],
    httpPort: 5173,
  })
  const svcCallsAfterCreate = state.serviceCalls.length
  await sprites.ensureService(rawSprite, {
    name: 'dev',
    cmd: 'npm',
    args: ['run', 'dev'],
    httpPort: 5173,
  })
  const svcCallsAfterMatch = state.serviceCalls.length
  await sprites.ensureService(rawSprite, {
    name: 'dev',
    cmd: 'npm',
    args: ['run', 'dev', '--port', '4000'],
    httpPort: 4000,
  })
  const svcCallsAfterChange = state.serviceCalls.length
  state.serviceReadbackMismatch = true
  const svcMismatchErr = await capture(() =>
    sprites.ensureService(rawSprite, {
      name: 'dev',
      cmd: 'node',
      args: ['server.js'],
      httpPort: 4000,
    }),
  )
  state.serviceReadbackMismatch = false

  // verifyEgress: filtered, open, both-failed, exec-error, plus no-rules provider -> open
  state.egressMode = 'filtered'
  const egressFiltered = await provider.verifyEgress()
  state.egressMode = 'open'
  const egressOpen = await provider.verifyEgress()
  state.egressMode = 'both-failed'
  const egressBothFailed = await provider.verifyEgress()
  state.egressMode = 'exec-error'
  const egressExecErr = await provider.verifyEgress()

  const openProvider = sprites.createProvider(
    { token: 'spr_test_token', namePrefix: 'mol-', egressPropagationMs: 0 },
    client,
  )
  state.egressMode = 'open'
  const egressNoRules = await openProvider.verifyEgress()

  // Destroy + 404 idempotent destroy
  await provider.destroy(sbx1.id)
  await provider.destroy(sbx1.id) // idempotent on 404
  await provider.destroy(sbx2.id)

  return {
    providerName: provider.name,
    helpers,
    missingTokenErr,
    templateIdErr,
    created: {
      id1: sbx1.id,
      id2: sbx2.id,
      shimWritten,
      envWritten,
      policyApplied: rec1.networkPolicy,
    },
    lookup: {
      got1Status: got1?.status,
      got2WarmStatus: got2Warm?.status,
      got2ColdStatus: got2Cold?.status,
      gotMissing,
      got500,
      listedIds: listed.map((s) => s.id),
    },
    previewUrl,
    exec: { execOk, execErr3 },
    files: { readBack, dirList, dirMissing },
    tarExtractCount: rec1.tarExtracts.length,
    resources: {
      lastUpdate: state.resourceUpdates.at(-1)?.policy,
      setCpuErr,
      setDiskErr,
    },
    ensureService: {
      svcCallsAfterCreate,
      svcCallsAfterMatch,
      svcCallsAfterChange,
      svcMismatchErr,
    },
    egress: {
      filtered: egressFiltered.state,
      open: egressOpen.state,
      bothFailed: egressBothFailed.state,
      execErr: egressExecErr.state,
      noRules: egressNoRules.state,
    },
  }
}

const out = input.mode === 'sprites' ? await runSpritesMode() : await runFlyioMode()
process.stdout.write(`${JSON.stringify(out)}\n`)
