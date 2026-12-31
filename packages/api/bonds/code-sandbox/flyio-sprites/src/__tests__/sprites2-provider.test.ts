import { describe, expect, it, vi } from 'vitest'

import { SPRITES_ACCESS_SHIM_PATH } from '../access-shim.js'
import type {
  SpriteV2Checkpoint,
  SpriteV2Config,
  SpriteV2Record,
  SpriteV2ServiceRecord,
} from '../client.js'
import { createProvider } from '../provider.js'
import type { PolicyRule } from '../types.js'

interface MockSpriteState {
  record: SpriteV2Record
  files: Map<string, { data: Uint8Array; owner: string }>
  dirs: Map<string, { owner: string; mode: number }>
  checkpoints: Map<
    string,
    SpriteV2Checkpoint & { files: Map<string, { data: Uint8Array; owner: string }> }
  >
  networkPolicy: PolicyRule[]
}

function createInitialDirs(): Map<string, { owner: string; mode: number }> {
  return new Map([
    ['/', { owner: '0:0', mode: 0o755 }],
    ['/tmp', { owner: '0:0', mode: 0o1777 }],
    ['/workspace', { owner: '1001:1001', mode: 0o755 }],
    ['/etc', { owner: '0:0', mode: 0o755 }],
    ['/mnt', { owner: '0:0', mode: 0o755 }],
    ['/mnt/root-only', { owner: '0:0', mode: 0o755 }],
  ])
}

function ensureMockDirs(
  dirs: Map<string, { owner: string; mode: number }>,
  targetDir: string,
  actor: string,
): { ok: boolean; error?: string } {
  const clean = targetDir.replace(/\/+$/, '') || '/'
  if (dirs.has(clean)) return { ok: true }
  const parts = clean.split('/').filter(Boolean)
  const missing: string[] = []
  let existing = '/'
  let cur = ''
  for (const part of parts) {
    cur += `/${part}`
    if (dirs.has(cur)) {
      existing = cur
    } else {
      missing.push(cur)
    }
  }
  const parentMeta = dirs.get(existing) ?? { owner: '0:0', mode: 0o755 }
  const canWrite = actor === '0:0' || parentMeta.owner === actor || (parentMeta.mode & 0o002) !== 0
  if (!canWrite) {
    return {
      ok: false,
      error: `mkdir: cannot create directory '${missing[0] ?? clean}': Permission denied`,
    }
  }
  for (const dir of missing) {
    dirs.set(dir, { owner: actor, mode: 0o755 })
  }
  return { ok: true }
}

/**
 * In-memory mock Sprites 2 HTTP server implementing enough of `/v1/sprites/*`
 * to exercise every provider and sandbox method end-to-end without network I/O.
 */
function createMockSpritesV2Server(opts?: {
  runningLimit?: number
  warmLimit?: number
  suspendDowngradesToWarm?: boolean
  nameBeingDeletedOnce?: string
  egressBlocksCanary?: boolean
  egressBlocksAllowed?: boolean
}) {
  const sprites = new Map<string, MockSpriteState>()
  const requests: Array<{ method: string; path: string; body?: unknown }> = []
  let deleteBounceRemaining = opts?.nameBeingDeletedOnce ? 1 : 0

  const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { 'content-type': 'application/json' },
    })

  const ndjson = (events: unknown[]) =>
    new Response(events.map((e) => JSON.stringify(e)).join('\n') + '\n', {
      status: 200,
      headers: { 'content-type': 'application/x-ndjson' },
    })

  const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input.toString())
    const method = init?.method ?? 'GET'
    const rawBody = init?.body
    const jsonBody =
      typeof rawBody === 'string' && rawBody.trim().startsWith('{')
        ? (JSON.parse(rawBody) as Record<string, unknown>)
        : undefined
    requests.push({ method, path: url.pathname, body: jsonBody })

    // GET /v1/sprites
    if (method === 'GET' && url.pathname === '/v1/sprites') {
      const prefix = url.searchParams.get('prefix') ?? ''
      const all = [...sprites.values()].map((s) => s.record)
      const filtered = prefix ? all.filter((r) => r.name.startsWith(prefix)) : all
      const running = all.filter((r) => r.status === 'running').length
      const warm = all.filter((r) => r.status === 'warm_stopped' || r.status === 'suspended').length
      return json({
        sprites: filtered,
        has_more: false,
        org: {
          name: 'test-org',
          running,
          warm,
          cold: all.length - running - warm,
          running_limit: opts?.runningLimit ?? 10,
          warm_limit: opts?.warmLimit ?? 50,
        },
      })
    }

    // POST /v1/sprites
    if (method === 'POST' && url.pathname === '/v1/sprites') {
      const name = String(jsonBody?.name ?? '')
      if (opts?.nameBeingDeletedOnce === name && deleteBounceRemaining > 0) {
        deleteBounceRemaining -= 1
        return json({ error: { code: 'name_being_deleted', message: 'deleting' } }, 409)
      }
      if (sprites.has(name)) {
        return json({ error: { code: 'already_exists', message: 'already exists' } }, 409)
      }
      const servicesInput = (jsonBody?.services ?? {}) as Record<string, SpriteV2ServiceRecord>
      const services: Record<string, SpriteV2ServiceRecord> = {}
      for (const [k, v] of Object.entries(servicesInput)) {
        services[k] = {
          ...v,
          public_url:
            k === 'http'
              ? `https://${name}.sprites.app`
              : `https://${k}--${name}--default--test-org.sprites.app`,
        }
      }
      const record: SpriteV2Record = {
        id: `sp_${name}`,
        name,
        ref: `test-org/${name}`,
        status: 'running',
        url: `https://${name}.sprites.app`,
        labels: (jsonBody?.labels as string[] | undefined) ?? [],
        config: (jsonBody?.config as SpriteV2Config | undefined) ?? { auto_idle: true },
        url_settings: jsonBody?.url_settings as SpriteV2Record['url_settings'],
        services,
        created_at: '2026-12-16T00:00:00.000Z',
        last_start: { at_ms: Date.parse('2026-12-16T00:00:01.000Z'), from: 'cold', resumed: false },
      }
      sprites.set(name, {
        record,
        files: new Map(),
        dirs: createInitialDirs(),
        checkpoints: new Map(),
        networkPolicy: [],
      })
      return ndjson([{ type: 'sprite', sprite: record }])
    }

    // Match /v1/sprites/{name}(/...)
    const m = /^\/v1\/sprites\/([^/]+)(\/.*)?$/.exec(url.pathname)
    if (!m) return json({ error: 'unknown route' }, 404)
    const name = decodeURIComponent(m[1])
    const rest = m[2] ?? ''
    const state = sprites.get(name)
    if (!state) {
      return json({ error: { code: 'not_found', message: `sprite ${name} not found` } }, 404)
    }

    if (method === 'GET' && rest === '') return json(state.record)

    if (method === 'PUT' && rest === '') {
      if (jsonBody?.labels) state.record.labels = jsonBody.labels as string[]
      if (jsonBody?.config) {
        state.record.config = { ...state.record.config, ...(jsonBody.config as SpriteV2Config) }
      }
      if (jsonBody?.url_settings) {
        state.record.url_settings = {
          ...state.record.url_settings,
          ...(jsonBody.url_settings as SpriteV2Record['url_settings']),
        }
      }
      return json(state.record)
    }

    if (method === 'DELETE' && rest === '') {
      sprites.delete(name)
      return new Response(null, { status: 204 })
    }

    if (method === 'POST' && rest === '/start') {
      const wasSuspended = state.record.status === 'suspended'
      state.record.status = 'running'
      state.record.last_start = {
        at_ms: Date.now(),
        from: wasSuspended ? 'suspended' : 'cold',
        resumed: wasSuspended,
      }
      return ndjson([
        {
          type: wasSuspended ? 'sprite_resumed' : 'sprite_started',
          status: 'running',
          from: wasSuspended ? 'suspended' : 'cold',
          resumed: wasSuspended,
        },
      ])
    }

    if (method === 'POST' && rest === '/stop') {
      const cold = Boolean(jsonBody?.cold)
      state.record.status = cold ? 'stopped' : 'warm_stopped'
      return ndjson([{ type: 'sprite_stopped', status: state.record.status }])
    }

    if (method === 'POST' && rest === '/suspend') {
      if (opts?.suspendDowngradesToWarm) {
        state.record.status = 'warm_stopped'
        return ndjson([
          {
            type: 'sprite_warm_stopped',
            status: 'warm_stopped',
            mode: 'warm',
            reason: 'network_policy',
          },
        ])
      }
      state.record.status = 'suspended'
      return ndjson([{ type: 'sprite_suspended', status: 'suspended', mode: 'suspend' }])
    }

    if (method === 'POST' && rest === '/policy/network') {
      state.networkPolicy = (jsonBody?.rules as PolicyRule[] | undefined) ?? []
      return json({ rules: state.networkPolicy })
    }

    if (method === 'PUT' && rest === '/fs/write') {
      const targetPath = url.searchParams.get('path') ?? ''
      const mkdirParents = url.searchParams.get('mkdirParents') !== 'false'
      const bytes = rawBody instanceof Uint8Array ? new Uint8Array(rawBody) : new Uint8Array()
      if (mkdirParents) {
        const parent = targetPath.slice(0, targetPath.lastIndexOf('/')) || '/'
        ensureMockDirs(state.dirs, parent, '0:0')
      }
      state.files.set(targetPath, { data: bytes, owner: '0:0' })
      return json({ path: targetPath, size: bytes.byteLength, mode: '0644' })
    }

    if (method === 'POST' && rest === '/checkpoint') {
      const cpId = (jsonBody?.id as string | undefined) ?? `v${state.checkpoints.size + 1}`
      const cloneFiles = new Map<string, { data: Uint8Array; owner: string }>()
      for (const [k, v] of state.files.entries()) {
        cloneFiles.set(k, { data: new Uint8Array(v.data), owner: v.owner })
      }
      state.checkpoints.set(cpId, {
        id: cpId,
        comment: jsonBody?.comment as string | undefined,
        create_time: '2026-12-16T01:00:00.000Z',
        files: cloneFiles,
      })
      return ndjson([{ type: 'complete', id: cpId }])
    }

    if (method === 'GET' && rest === '/checkpoints') {
      return json([...state.checkpoints.values()].map(({ files: _f, ...cp }) => cp))
    }

    if (method === 'DELETE' && rest.startsWith('/checkpoints/')) {
      const cpId = decodeURIComponent(rest.slice('/checkpoints/'.length))
      state.checkpoints.delete(cpId)
      return new Response(null, { status: 204 })
    }

    if (method === 'POST' && rest === '/fork') {
      const cpId = String(jsonBody?.id ?? '')
      const cp = state.checkpoints.get(cpId)
      if (!cp) return json({ error: { code: 'not_found', message: 'checkpoint missing' } }, 404)
      const newName = String(jsonBody?.new_sprite_name ?? '')
      if (sprites.has(newName)) {
        return json({ error: { code: 'already_exists', message: 'exists' } }, 409)
      }
      const record: SpriteV2Record = {
        id: `sp_${newName}`,
        name: newName,
        ref: `test-org/${newName}`,
        status: 'stopped',
        url: `https://${newName}.sprites.app`,
        labels: (jsonBody?.labels as string[] | undefined) ?? [],
        config: { ...state.record.config },
        url_settings: jsonBody?.url_settings as SpriteV2Record['url_settings'],
        services: {},
        created_at: '2026-12-16T02:00:00.000Z',
        fork_origin: { checkpoint_id: cpId, source_compute_ref: state.record.ref },
      }
      const forkedFiles = new Map<string, { data: Uint8Array; owner: string }>()
      for (const [k, v] of cp.files.entries()) {
        forkedFiles.set(k, { data: new Uint8Array(v.data), owner: v.owner })
      }
      sprites.set(newName, {
        record,
        files: forkedFiles,
        dirs: createInitialDirs(),
        checkpoints: new Map(),
        networkPolicy: [],
      })
      return ndjson([{ type: 'fork', sprite: record }])
    }

    if (method === 'PUT' && rest.startsWith('/services/')) {
      const svcName = decodeURIComponent(rest.slice('/services/'.length))
      state.record.services = {
        ...(state.record.services ?? {}),
        [svcName]: {
          ...(jsonBody as SpriteV2ServiceRecord),
          public_url:
            svcName === 'http'
              ? state.record.url
              : `https://${svcName}--${name}--default--test-org.sprites.app`,
        },
      }
      return ndjson([{ type: 'service', sprite: state.record }])
    }

    if (method === 'POST' && rest === '/exec') {
      const argv = (jsonBody?.argv as string[] | undefined) ?? []
      // Enforce real Fly Sprites 2 per-argument 8,192-byte ceiling (invalid_argv).
      if (argv.some((arg) => Buffer.byteLength(arg, 'utf8') > 8_192)) {
        return json({ error: { code: 'invalid_argv', message: 'Invalid argv.' } }, 400)
      }
      const encoding = (jsonBody?.output_encoding as string | undefined) ?? 'text'
      const asOut = (bytes: Uint8Array, stderr = '', exitCode = 0) => {
        const events: unknown[] = []
        if (bytes.byteLength > 0) {
          events.push({
            type: 'stdout',
            encoding: encoding === 'base64' ? 'base64' : 'text',
            data:
              encoding === 'base64'
                ? Buffer.from(bytes).toString('base64')
                : Buffer.from(bytes).toString('utf8'),
          })
        }
        if (stderr) {
          events.push({
            type: 'stderr',
            encoding: encoding === 'base64' ? 'base64' : 'text',
            data: encoding === 'base64' ? Buffer.from(stderr).toString('base64') : stderr,
          })
        }
        events.push({ type: 'exec', exit_status: exitCode })
        return ndjson(events)
      }

      // Default owner probe
      if (argv[2] === 'printf %s:%s "$(id -u)" "$(id -g)"') {
        return asOut(new TextEncoder().encode('1001:1001'))
      }

      // Platform env + access shim creation
      if (argv[0] === '/bin/sh' && argv[1] === '-c' && argv[2]?.includes('/etc/mol/env')) {
        const script = argv[2]
        const envMatch = /printf %s '([^']+)' \| base64 -d > \/etc\/mol\/env/.exec(script)
        if (envMatch) {
          state.files.set('/etc/mol/env', {
            data: new Uint8Array(Buffer.from(envMatch[1], 'base64')),
            owner: '0:0',
          })
        }
        const shimMatch =
          /printf %s '([^']+)' \| base64 -d > \/etc\/mol\/sprites-access-shim\.cjs/.exec(script)
        if (shimMatch) {
          state.files.set(SPRITES_ACCESS_SHIM_PATH, {
            data: new Uint8Array(Buffer.from(shimMatch[1], 'base64')),
            owner: '0:0',
          })
        }
        return asOut(new Uint8Array())
      }

      // mkdir -p -- <dir>
      if (argv[0] === 'mkdir' && argv[1] === '-p') {
        const targetDir = argv[2] === '--' ? argv[3] : argv[2]
        const actor = jsonBody?.user === 'root' ? '0:0' : '1001:1001'
        const mk = ensureMockDirs(state.dirs, String(targetDir ?? ''), actor)
        if (!mk.ok) return asOut(new Uint8Array(), `${mk.error}\n`, 1)
        return asOut(new Uint8Array())
      }

      // Inline small file write
      if (argv[2]?.includes('base64 -d > "$1"')) {
        const dest = argv[4]
        const b64 = argv[5]
        const parent = dest.slice(0, dest.lastIndexOf('/')) || '/'
        const mk = ensureMockDirs(state.dirs, parent, '1001:1001')
        if (!mk.ok) return asOut(new Uint8Array(), `${mk.error}\n`, 1)
        const parentMeta = state.dirs.get(parent)
        if (parentMeta && parentMeta.owner !== '1001:1001' && (parentMeta.mode & 0o002) === 0) {
          return asOut(new Uint8Array(), `sh: cannot create ${dest}: Permission denied\n`, 1)
        }
        state.files.set(dest, {
          data: new Uint8Array(Buffer.from(b64, 'base64')),
          owner: '1001:1001',
        })
        return asOut(new Uint8Array())
      }

      // chown [-h] owner -- target
      if (argv[0] === 'chown') {
        const dashIdx = argv.indexOf('--')
        const noDeref = argv[1] === '-h'
        const owner = noDeref ? argv[2] : argv[1]
        const target = dashIdx >= 0 ? argv[dashIdx + 1] : argv[argv.length - 1]
        const existing = state.files.get(target)
        if (existing) existing.owner = owner
        const existingDir = state.dirs.get(target)
        if (existingDir) existingDir.owner = owner
        return asOut(new Uint8Array())
      }

      // cat -- <path>
      if (argv[0] === 'cat' && argv[1] === '--') {
        const target = argv[2]
        const existing = state.files.get(target)
        if (!existing) {
          return asOut(new Uint8Array(), `cat: ${target}: No such file or directory\n`, 1)
        }
        return asOut(existing.data)
      }

      // rm -rf -- <path>
      if (argv[0] === 'rm' && (argv[1] === '-rf' || argv[1] === '-f')) {
        for (const p of argv.slice(3)) state.files.delete(p)
        return asOut(new Uint8Array())
      }

      // readDir probe
      if (argv[2]?.includes('[ -d "$p" ]')) {
        const dir = argv[4].replace(/\/+$/, '') || '/'
        const seen = new Map<string, { kind: 'd' | 'f'; size: number }>()
        for (const [filePath, entry] of state.files.entries()) {
          const prefix = dir === '/' ? '/' : `${dir}/`
          if (!filePath.startsWith(prefix)) continue
          const remainder = filePath.slice(prefix.length)
          if (!remainder) continue
          const slash = remainder.indexOf('/')
          if (slash === -1) {
            seen.set(remainder, { kind: 'f', size: entry.data.byteLength })
          } else {
            seen.set(remainder.slice(0, slash), { kind: 'd', size: 0 })
          }
        }
        if (seen.size === 0 && dir !== '/workspace') {
          return asOut(new Uint8Array(), `ENOENT: ${dir}\n`, 2)
        }
        const payload = [...seen.entries()]
          .map(([n, info]) => `${info.kind}\t${info.size}\0${n}\0\0`)
          .join('')
        return asOut(new TextEncoder().encode(payload))
      }

      // tar export
      if (argv[0] === 'tar' && argv.includes('-cf')) {
        return asOut(new TextEncoder().encode('TAR-ARCHIVE-BYTES'))
      }

      // tar import
      if (argv[2]?.includes('tar -xf')) {
        expect(argv[2]).toContain('--no-same-owner')
        expect(argv[2]).toContain('--no-same-permissions')
        const destMatch = /-C '([^']+)'/.exec(argv[2])
        const dest = destMatch?.[1] ?? '/workspace'
        state.files.set(`${dest}/imported.txt`, {
          data: new TextEncoder().encode('from-tar'),
          owner: '1001:1001',
        })
        return asOut(new Uint8Array())
      }

      // Egress curl probe
      if (argv[2]?.includes('curl -sI')) {
        const isCanary = argv[2].includes('https://example.com')
        const blocked = isCanary
          ? (opts?.egressBlocksCanary ?? state.networkPolicy.length > 0)
          : Boolean(opts?.egressBlocksAllowed)
        return asOut(new TextEncoder().encode(blocked ? 'BLOCKED\n' : 'OK\n'))
      }

      // Staged script execution: /bin/sh /tmp/.mol-*.sh
      if (argv[0] === '/bin/sh' && argv.length === 2 && argv[1].startsWith('/tmp/.mol-')) {
        const staged = state.files.get(argv[1])
        if (!staged) {
          return asOut(new Uint8Array(), `sh: 0: cannot open ${argv[1]}: No such file\n`, 127)
        }
        const scriptText = new TextDecoder().decode(staged.data)
        if (scriptText.includes('FAIL_EXIT_42')) {
          return asOut(new Uint8Array(), 'script failed\n', 42)
        }
        return asOut(new TextEncoder().encode(`staged:${staged.data.byteLength}`))
      }

      // Generic command
      return asOut(new TextEncoder().encode(`ran:${argv.join(' ')}`))
    }

    return json({ error: `unhandled ${method} ${url.pathname}` }, 500)
  })

  return { sprites, requests, fetch: mockFetch as typeof globalThis.fetch }
}

describe('SpritesSandboxProvider (Sprites 2 native)', () => {
  it('creates a sprite with image, resources, idle policy, labels, command service, and /etc/mol/env', async () => {
    const server = createMockSpritesV2Server({ nameBeingDeletedOnce: 'mol-app1' })
    const provider = createProvider({
      token: 'fm2_tok',
      baseUrl: 'https://api.sprites.test',
      defaultImage: 'ghcr.io/org/base:v1',
      idleTimeoutMs: 60_000,
      defaultNetworkRules: [{ domain: 'registry.npmjs.org', action: 'allow' }],
      fetch: server.fetch,
    })

    expect(provider.hostingCapabilities).toEqual({ longLived: true, routable: true })
    expect(provider.defaultIdleAction).toBe('suspend')

    const sandbox = await provider.create({
      projectId: 'app1',
      env: { API_KEY: 'abc' },
      selfDeliveredEnv: { SECRET_RUNTIME: 'not-persisted' },
      labels: { tier: 'pro' },
      resources: { cpu: 4, memoryMB: 4096, diskMB: 20480 },
      idleAction: 'off',
      command: ['node', 'server.js'],
      publishPorts: [3000],
      restartPolicy: 'always',
    })

    expect(sandbox.id).toBe('mol-app1')
    const state = server.sprites.get('mol-app1')!
    expect(state.record.config).toEqual({
      image_url: 'ghcr.io/org/base:v1',
      auto_idle: false,
      idle_timeout_ms: 60_000,
      max_cpus: 4,
      max_ram_gb: 4,
      max_disk_gb: 20,
    })
    expect(state.record.labels).toEqual(['tier:pro', 'mol-project:app1'])
    expect(state.record.services?.http?.endpoint).toEqual({ port: 3000, protocol: 'http' })
    expect(state.networkPolicy).toEqual([{ domain: 'registry.npmjs.org', action: 'allow' }])

    // /etc/mol/env contains API_KEY + VITE_ALLOWED_HOSTS + access shim, NOT selfDeliveredEnv
    const envText = new TextDecoder().decode(state.files.get('/etc/mol/env')!.data)
    expect(envText).toContain("export API_KEY='abc'")
    expect(envText).toContain("export VITE_ALLOWED_HOSTS='.sprites.app'")
    expect(envText).toContain(SPRITES_ACCESS_SHIM_PATH)
    expect(envText).not.toContain('SECRET_RUNTIME')
    expect(state.files.has(SPRITES_ACCESS_SHIM_PATH)).toBe(true)

    expect(sandbox.getPreviewUrl(3000)).toBe('https://mol-app1.sprites.app')
  })

  it('skips access shim when installAccessShim is false and validates selfDeliveredEnv names', async () => {
    const server = createMockSpritesV2Server()
    const provider = createProvider({
      token: 'fm2_tok',
      baseUrl: 'https://api.sprites.test',
      installAccessShim: false,
      fetch: server.fetch,
    })

    await expect(
      provider.create({ projectId: 'bad', selfDeliveredEnv: { 'BAD NAME': '1' } }),
    ).rejects.toThrow(/environment variable name/)
    expect(server.sprites.size).toBe(0)

    await provider.create({ projectId: 'clean' })
    const state = server.sprites.get('mol-clean')!
    expect(state.files.has(SPRITES_ACCESS_SHIM_PATH)).toBe(false)
    const envText = new TextDecoder().decode(state.files.get('/etc/mol/env')!.data)
    expect(envText).not.toContain('NODE_OPTIONS')
  })

  it('supports binary-safe file ops with non-root ownership on user paths and root on /etc', async () => {
    const server = createMockSpritesV2Server()
    const provider = createProvider({
      token: 'fm2_tok',
      baseUrl: 'https://api.sprites.test',
      fetch: server.fetch,
    })
    const sandbox = await provider.create({ projectId: 'files' })
    const state = server.sprites.get('mol-files')!

    // Small file -> single inline exec, owned by 1001:1001
    await sandbox.writeFile('/workspace/small.txt', 'hello')
    expect(await sandbox.readFile('/workspace/small.txt')).toBe('hello')
    expect(state.files.get('/workspace/small.txt')?.owner).toBe('1001:1001')

    // Larger binary file (> 4 KiB) -> creates newly needed parent dirs as default user (1001:1001 0755),
    // writes bytes via PUT /fs/write, and restores file ownership to 1001:1001.
    const payload = new Uint8Array(6000)
    for (let i = 0; i < payload.length; i++) payload[i] = i & 0xff
    await sandbox.writeFileBytes!('/workspace/sub/deep/data.bin', payload)
    const roundTripped = await sandbox.readFileBytes!('/workspace/sub/deep/data.bin')
    expect(Array.from(roundTripped)).toEqual(Array.from(payload))
    expect(state.files.get('/workspace/sub/deep/data.bin')?.owner).toBe('1001:1001')
    expect(state.dirs.get('/workspace/sub')).toEqual({ owner: '1001:1001', mode: 0o755 })
    expect(state.dirs.get('/workspace/sub/deep')).toEqual({ owner: '1001:1001', mode: 0o755 })

    // Large temp extractor (> 4 KiB) under /tmp/mol-fetch-*: newly created parent dir gets
    // default-user ownership (0755, never 0777) while /tmp (0:0 01777) and / (0:0 0755) stay untouched.
    const largeExtractor = 'const x = 1;\n'.repeat(600)
    expect(Buffer.byteLength(largeExtractor, 'utf8')).toBeGreaterThan(4_096)
    await sandbox.writeFile('/tmp/mol-fetch-abc123/extract.mjs', largeExtractor)
    expect(state.files.get('/tmp/mol-fetch-abc123/extract.mjs')?.owner).toBe('1001:1001')
    expect(state.dirs.get('/tmp/mol-fetch-abc123')).toEqual({ owner: '1001:1001', mode: 0o755 })
    expect(state.dirs.get('/tmp')).toEqual({ owner: '0:0', mode: 0o1777 })
    expect(state.dirs.get('/')).toEqual({ owner: '0:0', mode: 0o755 })

    // Direct large write in /tmp never chowns /tmp itself.
    await sandbox.writeFile('/tmp/direct-large.bin', 'z'.repeat(5_000))
    expect(state.files.get('/tmp/direct-large.bin')?.owner).toBe('1001:1001')
    expect(state.dirs.get('/tmp')).toEqual({ owner: '0:0', mode: 0o1777 })

    // Pre-existing root-only parent dir: default user cannot create dirs there, so root-only
    // directories stay root-owned (no privilege escalation).
    await sandbox.writeFile('/mnt/root-only/sub/file.bin', 'r'.repeat(5_000))
    expect(state.dirs.get('/mnt/root-only')).toEqual({ owner: '0:0', mode: 0o755 })
    expect(state.dirs.get('/mnt/root-only/sub')).toEqual({ owner: '0:0', mode: 0o755 })

    // System path -> PUT /fs/write, keeps root ownership (0:0) on file and created subdirs.
    await sandbox.writeFile('/etc/sub/custom.conf', 'k=v\n'.repeat(1_500))
    expect(state.files.get('/etc/sub/custom.conf')?.owner).toBe('0:0')
    expect(state.dirs.get('/etc/sub')).toEqual({ owner: '0:0', mode: 0o755 })
    await sandbox.writeFile('/etc/custom.conf', 'k=v')
    expect(state.files.get('/etc/custom.conf')?.owner).toBe('0:0')

    // readDir + ENOENT + deleteFile
    const entries = await sandbox.readDir('/workspace')
    expect(entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'small.txt', type: 'file', size: 5 }),
        expect.objectContaining({ name: 'sub', type: 'directory' }),
      ]),
    )
    await expect(sandbox.readDir('/does-not-exist')).rejects.toThrow(/ENOENT/)

    await sandbox.deleteFile('/workspace/small.txt')
    await expect(sandbox.readFile('/workspace/small.txt')).rejects.toMatchObject({
      code: 'ENOENT',
      statusCode: 404,
    })

    // exportFiles + importFiles
    await expect(sandbox.exportFiles!('/')).rejects.toThrow(/requires an absolute directory/)

    const exported: Uint8Array[] = []
    for await (const chunk of await sandbox.exportFiles!('/workspace')) exported.push(chunk)
    expect(Buffer.concat(exported).toString('utf8')).toBe('TAR-ARCHIVE-BYTES')

    async function* fakeTar() {
      yield new TextEncoder().encode('TAR-BYTES')
    }
    await sandbox.importFiles!('/workspace/imported', fakeTar())
    expect(await sandbox.readFile('/workspace/imported/imported.txt')).toBe('from-tar')
  })

  it('honestly reports hibernation/resume outcomes, supports setResources and setIdleAction', async () => {
    const server = createMockSpritesV2Server()
    const provider = createProvider({
      token: 'fm2_tok',
      baseUrl: 'https://api.sprites.test',
      fetch: server.fetch,
    })
    const sandbox = await provider.create({ projectId: 'life' })

    const hib = await sandbox.hibernate!()
    expect(hib).toMatchObject({ processesPreserved: true, mechanism: 'suspend' })
    expect(sandbox.status).toBe('sleeping')

    const res = await sandbox.resume!()
    expect(res).toMatchObject({ processesPreserved: true, mechanism: 'suspend' })
    expect(sandbox.status).toBe('running')

    await sandbox.stop()
    expect(sandbox.status).toBe('stopped')
    const coldRes = await sandbox.resume!()
    expect(coldRes).toMatchObject({ processesPreserved: false, mechanism: 'cold' })

    // setResources updates CPU, RAM, disk
    await sandbox.setResources!({ cpu: 8, memoryMB: 8192, diskMB: 30720 })
    expect(server.sprites.get('mol-life')?.record.config).toMatchObject({
      max_cpus: 8,
      max_ram_gb: 8,
      max_disk_gb: 30,
    })

    // setIdleAction skips PUT when unchanged, updates when changed
    const putsBefore = server.requests.filter((r) => r.method === 'PUT').length
    await sandbox.setIdleAction!('suspend')
    expect(server.requests.filter((r) => r.method === 'PUT').length).toBe(putsBefore)
    await sandbox.setIdleAction!('stop')
    expect(server.sprites.get('mol-life')?.record.config?.auto_idle).toBe('warm')
  })

  it('reports processesPreserved: false when Sprites 2 downgrades suspend to warm-stop', async () => {
    const server = createMockSpritesV2Server({ suspendDowngradesToWarm: true })
    const provider = createProvider({
      token: 'fm2_tok',
      baseUrl: 'https://api.sprites.test',
      fetch: server.fetch,
    })
    const sandbox = await provider.create({ projectId: 'warm' })

    const hib = await sandbox.hibernate!()
    expect(hib.processesPreserved).toBe(false)
    expect(hib.mechanism).toBe('warm_stopped')
    expect(hib.detail).toContain('network_policy')
  })

  it('commits templates, forks sandboxes from them, tracks inUse, and refuses in-use deletion', async () => {
    const server = createMockSpritesV2Server()
    const provider = createProvider({
      token: 'fm2_tok',
      baseUrl: 'https://api.sprites.test',
      fetch: server.fetch,
    })

    // Refuses unknown template without falling back to base image
    await expect(
      provider.create({ projectId: 'fork-missing', templateId: 'nonexistent' }),
    ).rejects.toThrow(/does not exist/)

    const src = await provider.create({ projectId: 'seed' })
    await src.writeFile('/workspace/seed.txt', 'seeded-content')

    const tpl = await provider.commitTemplate!({
      sandboxId: src.id,
      templateId: 'saas-starter-v1',
      label: 'SaaS Starter v1',
    })
    expect(tpl.id).toBe('saas-starter-v1')
    expect(tpl.label).toBe('SaaS Starter v1')
    expect(tpl.inUse).toBe(false)

    // Source temp checkpoint was cleaned up, and source can be destroyed safely
    expect(server.sprites.get('mol-seed')?.checkpoints.size).toBe(0)
    await provider.destroy(src.id)

    // Template holder is hidden from list() and find()
    expect(await provider.list()).toEqual([])
    expect(await provider.find()).toEqual([])

    // Template is visible in getTemplate / listTemplates
    const fetched = await provider.getTemplate!('saas-starter-v1')
    expect(fetched).toMatchObject({ id: 'saas-starter-v1', label: 'SaaS Starter v1', inUse: false })
    expect(await provider.listTemplates!({ idPrefix: 'saas-' })).toHaveLength(1)
    expect(await provider.listTemplates!({ idPrefix: 'other-' })).toHaveLength(0)

    // Fork a new sandbox from a template holder whose own `auto_idle` is `'warm'`
    // (the real production holder policy so cold template sprites bill $0).
    // Without explicit `idleAction`, the fork must still apply the provider's
    // `defaultIdleAction` (`'suspend'`) instead of inheriting `'warm'`.
    const holderName = [...server.sprites.keys()].find((k) => k.startsWith('mol-tpl-'))!
    server.sprites.get(holderName)!.record.config = {
      ...server.sprites.get(holderName)!.record.config,
      auto_idle: 'warm',
    }
    const forked = await provider.create({ projectId: 'user-1', templateId: 'saas-starter-v1' })
    expect(forked.status).toBe('running')
    expect(server.sprites.get(forked.id)!.record.config?.auto_idle).toBe('suspend')
    expect(await forked.readFile('/workspace/seed.txt')).toBe('seeded-content')

    // Template now reports inUse: true and refuses removal
    expect((await provider.getTemplate!('saas-starter-v1'))?.inUse).toBe(true)
    await expect(provider.removeTemplate!('saas-starter-v1')).rejects.toThrow(/forked from it/)

    // A fork that is already in asynchronous `deleting` state does not block removal
    server.sprites.get(forked.id)!.record.status = 'deleting'
    expect((await provider.getTemplate!('saas-starter-v1'))?.inUse).toBe(false)

    // Destroy fork -> removeTemplate succeeds
    await provider.destroy(forked.id)
    expect((await provider.getTemplate!('saas-starter-v1'))?.inUse).toBe(false)

    // A template holder in asynchronous `deleting` state reads as absent
    server.sprites.get(holderName)!.record.status = 'deleting'
    expect(await provider.getTemplate!('saas-starter-v1')).toBeNull()
    expect(await provider.listTemplates!()).toEqual([])
    server.sprites.get(holderName)!.record.status = 'stopped'

    await provider.removeTemplate!('saas-starter-v1')
    expect(await provider.getTemplate!('saas-starter-v1')).toBeNull()
  })

  it('implements describe, find, countActive, capacity, readOnly, and per-service getPreviewUrl', async () => {
    const server = createMockSpritesV2Server({ runningLimit: 25, warmLimit: 100 })
    const provider = createProvider({
      token: 'fm2_tok',
      baseUrl: 'https://api.sprites.test',
      fetch: server.fetch,
    })

    const s1 = await provider.create({
      projectId: 'alpha',
      labels: { env: 'prod' },
      command: ['node', 'api.js'],
      publishPorts: [4000],
    })
    await provider.client!.putService(s1.id, 'web', {
      process: { argv: ['vite'] },
      endpoint: { port: 5173, protocol: 'http' },
    })
    const s1Reloaded = await provider.get(s1.id)
    expect(s1Reloaded.getPreviewUrl(5173)).toBe(
      'https://web--mol-alpha--default--test-org.sprites.app',
    )
    expect(s1Reloaded.getPreviewUrl(4000)).toBe('https://mol-alpha.sprites.app')

    const desc = await provider.describe!(s1.id)
    expect(desc).toMatchObject({
      id: 'mol-alpha',
      projectId: 'alpha',
      status: 'running',
      labels: { env: 'prod', 'mol-project': 'alpha' },
    })
    expect(desc?.ports.map((p) => p.sandboxPort)).toEqual(expect.arrayContaining([4000, 5173]))
    expect(await provider.describe!('mol-missing')).toBeNull()

    expect(await provider.find!({ labels: { env: 'prod' } })).toHaveLength(1)
    expect(await provider.find!({ labels: { env: 'staging' } })).toHaveLength(0)
    expect(await provider.countActive!()).toBe(1)

    const cap = await provider.capacity!()
    expect(cap).toMatchObject({
      admits: true,
      detail: 'Sprites 2 test-org: 1/25 running sprites.',
    })

    const ro = await provider.readOnly!(s1.id)
    expect(ro).not.toBeNull()
    await s1.writeFile('/workspace/ro.txt', 'readonly-check')
    expect(new TextDecoder().decode(await ro!.readFileBytes!('/workspace/ro.txt'))).toBe(
      'readonly-check',
    )
    expect(await provider.readOnly!('mol-missing')).toBeNull()
    await s1.stop()
    expect(await provider.readOnly!(s1.id)).toBeNull()
  })

  it('verifyEgress reports filtered, open, and inconclusive accurately and deletes the probe sprite', async () => {
    // 1. Filtered
    const filteredServer = createMockSpritesV2Server({ egressBlocksCanary: true })
    const p1 = createProvider({
      token: 'fm2_tok',
      baseUrl: 'https://api.sprites.test',
      defaultNetworkRules: [{ domain: 'registry.npmjs.org', action: 'allow' }],
      egressPropagationMs: 0,
      fetch: filteredServer.fetch,
    })
    expect((await p1.verifyEgress()).state).toBe('filtered')
    expect(filteredServer.sprites.size).toBe(0)

    // 2. Open (no rules)
    const openServer = createMockSpritesV2Server({ egressBlocksCanary: false })
    const p2 = createProvider({
      token: 'fm2_tok',
      baseUrl: 'https://api.sprites.test',
      egressPropagationMs: 0,
      fetch: openServer.fetch,
    })
    expect((await p2.verifyEgress()).state).toBe('open')
    expect(openServer.sprites.size).toBe(0)

    // 3. Inconclusive (allowed target also blocked)
    const deadServer = createMockSpritesV2Server({
      egressBlocksCanary: true,
      egressBlocksAllowed: true,
    })
    const p3 = createProvider({
      token: 'fm2_tok',
      baseUrl: 'https://api.sprites.test',
      defaultNetworkRules: [{ domain: 'registry.npmjs.org', action: 'allow' }],
      egressPropagationMs: 0,
      fetch: deadServer.fetch,
    })
    expect((await p3.verifyEgress()).state).toBe('inconclusive')
    expect(deadServer.sprites.size).toBe(0)
  })

  it('stages >8 KiB exec commands via /fs/write so Sprites 2 invalid_argv is never hit and cleans up temp scripts', async () => {
    const server = createMockSpritesV2Server()
    const provider = createProvider({
      token: 'fm2_tok',
      baseUrl: 'https://api.sprites.test',
      fetch: server.fetch,
    })

    const sandbox = await provider.create({ projectId: 'long-exec' })
    const largeCmd = `echo ${'x'.repeat(20_000)}`
    const ok = await sandbox.exec(largeCmd, {
      cwd: '/workspace',
      env: { FOO: 'bar' },
      timeout: 15_000,
    })
    expect(ok.exitCode).toBe(0)
    expect(ok.stdout).toBe(`staged:${Buffer.byteLength(largeCmd, 'utf8')}`)

    // Temp script must be cleaned up after execution (including on non-zero exit).
    const spriteState = server.sprites.get(sandbox.id)!
    const leakedAfterOk = [...spriteState.files.keys()].filter((p) =>
      p.startsWith('/tmp/.mol-exec-'),
    )
    expect(leakedAfterOk).toEqual([])

    const failingLargeCmd = `FAIL_EXIT_42 # ${'y'.repeat(12_000)}`
    const fail = await sandbox.exec(failingLargeCmd)
    expect(fail.exitCode).toBe(42)
    expect(fail.stderr).toContain('script failed')
    const leakedAfterFail = [...spriteState.files.keys()].filter((p) =>
      p.startsWith('/tmp/.mol-exec-'),
    )
    expect(leakedAfterFail).toEqual([])
  })

  it('falls back to /fs/write for /etc/mol/env when creation env exceeds Sprites 2 8 KiB argv ceiling', async () => {
    const server = createMockSpritesV2Server()
    const provider = createProvider({
      token: 'fm2_tok',
      baseUrl: 'https://api.sprites.test',
      fetch: server.fetch,
    })

    const bigSecret = 'A'.repeat(10_000)
    const sandbox = await provider.create({
      projectId: 'big-env',
      env: { HUGE_CERT: bigSecret },
    })
    const spriteState = server.sprites.get(sandbox.id)!
    const envFile = spriteState.files.get('/etc/mol/env')
    expect(envFile).toBeDefined()
    expect(new TextDecoder().decode(envFile!.data)).toContain(`HUGE_CERT='${bigSecret}'`)
    expect(spriteState.files.get(SPRITES_ACCESS_SHIM_PATH)).toBeDefined()
  })

  it('stages >8 KiB spawn commands owned by default user, self-unlinks at start, and never calls exec on close', async () => {
    const server = createMockSpritesV2Server()
    const seenUrls: string[] = []
    const sockets: FakeWs[] = []
    class FakeWs {
      binaryType = 'arraybuffer'
      constructor(public url: string) {
        seenUrls.push(url)
        sockets.push(this)
        queueMicrotask(() => this.emit('open', {}))
      }
      private listeners = new Map<string, Array<(ev: unknown) => void>>()
      addEventListener(type: string, cb: (ev: unknown) => void) {
        const list = this.listeners.get(type) ?? []
        list.push(cb)
        this.listeners.set(type, list)
      }
      removeEventListener(type: string, cb: (ev: unknown) => void) {
        const list = this.listeners.get(type) ?? []
        this.listeners.set(
          type,
          list.filter((fn) => fn !== cb),
        )
      }
      emit(type: string, ev: unknown) {
        for (const fn of [...(this.listeners.get(type) ?? [])]) fn(ev)
      }
      send() {}
      close() {
        this.emit('close', {})
      }
    }

    const provider = createProvider({
      token: 'fm2_tok',
      baseUrl: 'https://api.sprites.test',
      fetch: server.fetch,
      WebSocket: FakeWs as unknown as typeof globalThis.WebSocket,
    })

    const sandbox = await provider.create({ projectId: 'long-spawn' })
    const largeSpawn = `echo ${'z'.repeat(15_000)}`
    const handle = await sandbox.spawn!(largeSpawn)
    expect(seenUrls).toHaveLength(1)
    expect(seenUrls[0]).toContain('%2Ftmp%2F.mol-spawn-')
    expect(seenUrls[0]).toContain('rm+-f+--+')
    expect(seenUrls[0]).toContain('%2Fproc%2Fself%2Ffd%2F3')
    expect(seenUrls[0].length).toBeLessThan(2_000)

    const spriteState = server.sprites.get(sandbox.id)!
    const stagedBeforeClose = [...spriteState.files.entries()].filter(([p]) =>
      p.startsWith('/tmp/.mol-spawn-'),
    )
    expect(stagedBeforeClose).toHaveLength(1)
    // Must be owned by the non-root default user so the spawned shell can unlink
    // it inside sticky /tmp without needing a root exec after close.
    expect(stagedBeforeClose[0][1].owner).toBe('1001:1001')

    // Suspend the sprite, then close the PTY stream as Sprites 2 does on suspend.
    // Closing must NOT issue POST /exec (which would immediately wake the sprite).
    await sandbox.hibernate!()
    const execCountBeforeClose = server.requests.filter(
      (r) => r.method === 'POST' && r.path === `/v1/sprites/${sandbox.id}/exec`,
    ).length
    sockets[0].emit('close', {})
    await new Promise((resolve) => setTimeout(resolve, 25))
    const execCountAfterClose = server.requests.filter(
      (r) => r.method === 'POST' && r.path === `/v1/sprites/${sandbox.id}/exec`,
    ).length
    expect(execCountAfterClose).toBe(execCountBeforeClose)
    expect(spriteState.record.status).toBe('suspended')
    void handle
  })

  it('cleans up the staged spawn temp script if opening the spawn WebSocket fails', async () => {
    const server = createMockSpritesV2Server()
    class FailingWs {
      binaryType = 'arraybuffer'
      private listeners = new Map<string, Array<(ev: unknown) => void>>()
      constructor() {
        queueMicrotask(() => this.emit('error', { message: 'connect refused' }))
      }
      addEventListener(type: string, cb: (ev: unknown) => void) {
        const list = this.listeners.get(type) ?? []
        list.push(cb)
        this.listeners.set(type, list)
      }
      removeEventListener(type: string, cb: (ev: unknown) => void) {
        const list = this.listeners.get(type) ?? []
        this.listeners.set(
          type,
          list.filter((fn) => fn !== cb),
        )
      }
      emit(type: string, ev: unknown) {
        for (const fn of [...(this.listeners.get(type) ?? [])]) fn(ev)
      }
    }

    const provider = createProvider({
      token: 'fm2_tok',
      baseUrl: 'https://api.sprites.test',
      fetch: server.fetch,
      WebSocket: FailingWs as unknown as typeof globalThis.WebSocket,
    })

    const sandbox = await provider.create({ projectId: 'spawn-fail' })
    await expect(sandbox.spawn!(`echo ${'z'.repeat(15_000)}`)).rejects.toThrow(/connect refused/)
    const spriteState = server.sprites.get(sandbox.id)!
    const leaked = [...spriteState.files.keys()].filter((p) => p.startsWith('/tmp/.mol-spawn-'))
    expect(leaked).toEqual([])
  })
})
