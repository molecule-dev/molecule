import { describe, expect, it, vi } from 'vitest'

import type { AITool } from '@molecule/api-ai'

import { normalizeToolInput } from '../input-normalizer.js'
import {
  createMultiFileTools,
  MAX_BATCH_WRITE_CHARS,
  MAX_BATCH_WRITE_FILES,
  MULTI_FILE_TOOL_SCHEMAS,
  type MultiFileBatchResult,
  type MultiFileBatchTarget,
} from '../multi-file-tools.js'
import { buildTools, computeContentRevision } from '../tools.js'
import type { ExecutionBackend } from '../types.js'

function makeMemoryBackend(initial: Record<string, string> = {}): {
  backend: ExecutionBackend
  files: Map<string, string>
} {
  const files = new Map<string, string>(Object.entries(initial))
  const backend: ExecutionBackend = {
    projectRoot: '/workspace',
    async readFile(path: string) {
      const value = files.get(path)
      if (value === undefined) throw new Error(`ENOENT: ${path}`)
      return value
    },
    async writeFile(path: string, content: string) {
      files.set(path, content)
    },
    async deleteFile(path: string) {
      files.delete(path)
    },
    async readDir() {
      return []
    },
    async run() {
      return { stdout: '', stderr: '', exitCode: 0 }
    },
  }
  return { backend, files }
}

describe('multi-file tools (write_files & edit_files)', () => {
  it('writes independent files concurrently and returns per-file attribution', async () => {
    const { backend, files } = makeMemoryBackend()
    const tools = buildTools(backend, { multiFileTools: true })
    const writeFiles = tools.find((t) => t.name === 'write_files')!
    expect(writeFiles).toBeDefined()

    const result = (await writeFiles.execute({
      files: [
        { path: 'src/a.ts', content: 'export const a = 1\n' },
        { path: 'src/b.ts', content: 'export const b = 2\n' },
      ],
    })) as MultiFileBatchResult

    expect(result.ok).toBe(true)
    expect(result.applied).toBe(2)
    expect(result.failed).toBe(0)
    expect(result.blocked).toBe(0)
    expect(result.skipped).toBe(0)
    expect(result.results.map((r) => [r.index, r.path, r.status])).toEqual([
      [0, 'src/a.ts', 'applied'],
      [1, 'src/b.ts', 'applied'],
    ])
    expect(files.get('/workspace/src/a.ts')).toBe('export const a = 1\n')
    expect(files.get('/workspace/src/b.ts')).toBe('export const b = 2\n')
  })

  it('keeps default buildTools unchanged when multiFileTools is omitted so host wrappers cannot be bypassed', () => {
    const { backend } = makeMemoryBackend()
    const defaultNames = buildTools(backend).map((t) => t.name)
    expect(defaultNames).not.toContain('write_files')
    expect(defaultNames).not.toContain('edit_files')
  })

  it('serializes same-path aliases in order while executing distinct files concurrently', async () => {
    const events: string[] = []
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const writeFile: Pick<AITool, 'execute'> = {
      async execute(input) {
        const { path, content } = input as { path: string; content: string }
        events.push(`start:${path}:${content}`)
        if (content === 'v1') {
          await firstGate
        }
        events.push(`end:${path}:${content}`)
        return { ok: true, totalLines: 1 }
      },
    }
    const [writeFiles] = createMultiFileTools({ writeFile, projectRoot: '/workspace' })

    const runPromise = writeFiles!.execute({
      files: [
        { path: 'src/shared.ts', content: 'v1' },
        { path: './src/../src/shared.ts', content: 'v2' },
        { path: 'src/other.ts', content: 'other' },
      ],
    }) as Promise<MultiFileBatchResult>

    // Give microtasks a turn: other.ts must complete even while v1 is still waiting,
    // while v2 (same canonical path alias) must NOT start until v1 finishes.
    await new Promise((r) => setTimeout(r, 15))
    expect(events).toContain('start:src/shared.ts:v1')
    expect(events).toContain('end:src/other.ts:other')
    expect(events).not.toContain('start:./src/../src/shared.ts:v2')

    releaseFirst()
    const result = await runPromise
    expect(result.ok).toBe(true)
    expect(events.indexOf('end:src/shared.ts:v1')).toBeLessThan(
      events.indexOf('start:./src/../src/shared.ts:v2'),
    )
  })

  it('handles mixed success, reports failing replacementIndex atomically, and skips subsequent same-path operations after refusal/failure', async () => {
    const { backend, files } = makeMemoryBackend({
      '/workspace/src/good.ts': 'export const x = 1\n',
      '/workspace/src/bad.ts': 'export const a = 1\nexport const b = 2\n',
    })
    const baseTools = buildTools(backend)
    const singularEdit = baseTools.find((t) => t.name === 'edit_file')!
    const [editFiles] = createMultiFileTools({ editFile: singularEdit, projectRoot: '/workspace' })

    const result = (await editFiles!.execute({
      files: [
        {
          path: 'src/good.ts',
          replacements: [{ old_string: 'x = 1', new_string: 'x = 42' }],
        },
        {
          path: 'src/bad.ts',
          replacements: [
            { old_string: 'a = 1', new_string: 'a = 10' },
            { old_string: 'does_not_exist', new_string: 'y = 2' },
          ],
        },
        {
          path: './src/bad.ts',
          replacements: [{ old_string: 'b = 2', new_string: 'b = 20' }],
        },
      ],
    })) as MultiFileBatchResult

    expect(result.ok).toBe(false)
    expect(result.applied).toBe(1)
    expect(result.failed).toBe(1)
    expect(result.skipped).toBe(1)
    expect(result.results[0]).toMatchObject({ index: 0, path: 'src/good.ts', status: 'applied' })
    expect(result.results[1]).toMatchObject({
      index: 1,
      path: 'src/bad.ts',
      status: 'failed',
      error: expect.objectContaining({ replacementIndex: 1 }),
    })
    expect(result.results[2]).toMatchObject({
      index: 2,
      path: './src/bad.ts',
      status: 'skipped',
      error: expect.objectContaining({ code: 'PRIOR_PATH_FAILURE' }),
    })
    // Atomic per-file edit: first replacement in src/bad.ts did not land because replacement #2 failed.
    expect(files.get('/workspace/src/good.ts')).toBe('export const x = 42\n')
    expect(files.get('/workspace/src/bad.ts')).toBe('export const a = 1\nexport const b = 2\n')
  })

  it('routes every child operation through host wrappers (hooks, guards, path traversal, placeholder refusal) with zero bypass', async () => {
    const { backend, files } = makeMemoryBackend({ '/workspace/src/a.ts': 'old\n' })
    const baseTools = buildTools(backend, { pathGuards: true })
    const singularWrite = baseTools.find((t) => t.name === 'write_file')!
    const hookCalls: string[] = []
    const wrappedWrite: Pick<AITool, 'execute'> = {
      async execute(input) {
        const {
          path,
          content,
          intentional_redaction_placeholder: intentionalPlaceholder,
        } = input as {
          path: string
          content: string
          intentional_redaction_placeholder?: boolean
        }
        hookCalls.push(`pre:${path}`)
        if (content.includes('[REDACTED]') && !intentionalPlaceholder) {
          return {
            error: 'Refused write carrying [REDACTED] placeholder.',
            blocked: true,
          }
        }
        const res = await singularWrite.execute(input)
        hookCalls.push(`post:${path}`)
        return res
      },
    }
    const [writeFiles] = createMultiFileTools({
      writeFile: wrappedWrite,
      projectRoot: '/workspace',
    })

    const result = (await writeFiles!.execute({
      files: [
        { path: '../escape.ts', content: 'nope' },
        { path: 'src/secret.ts', content: 'const token = "[REDACTED]"' },
        { path: 'src/secret.ts', content: 'export const followUp = true\n' },
        {
          path: 'src/intentional.ts',
          content: 'const label = "[REDACTED]"\n',
          intentional_redaction_placeholder: true,
        },
      ],
    })) as MultiFileBatchResult

    expect(result.ok).toBe(false)
    expect(result.blocked).toBe(2)
    expect(result.skipped).toBe(1)
    expect(result.applied).toBe(1)
    expect(result.results[0]).toMatchObject({ status: 'blocked' })
    expect(result.results[1]).toMatchObject({ status: 'blocked' })
    expect(result.results[2]).toMatchObject({
      status: 'skipped',
      error: expect.objectContaining({ code: 'PRIOR_PATH_FAILURE' }),
    })
    expect(result.results[3]).toMatchObject({ status: 'applied' })
    expect(hookCalls).toContain('pre:../escape.ts')
    expect(hookCalls).toContain('pre:src/secret.ts')
    expect(hookCalls).not.toContain('post:src/secret.ts')
    expect(hookCalls).toContain('post:src/intentional.ts')
    expect(files.has('/escape.ts')).toBe(false)
    expect(files.has('/workspace/src/secret.ts')).toBe(false)
    expect(files.get('/workspace/src/intentional.ts')).toBe('const label = "[REDACTED]"\n')
  })

  it('honors startup-file barriers and invokes runBatch once per concurrent wave with all prospective targets', async () => {
    const order: string[] = []
    const batchWaves: Array<readonly MultiFileBatchTarget[]> = []
    const writeFile: Pick<AITool, 'execute'> = {
      async execute(input) {
        const { path } = input as { path: string }
        order.push(`start:${path}`)
        await new Promise((r) => setTimeout(r, 5))
        order.push(`end:${path}`)
        return { ok: true, totalLines: 1 }
      },
    }
    const [writeFiles] = createMultiFileTools({
      writeFile,
      projectRoot: '/workspace',
      isBarrierPath: (p) => p.endsWith('/package.json'),
      runBatch: (targets, start) => {
        batchWaves.push(targets)
        return start()
      },
    })

    const result = (await writeFiles!.execute({
      files: [
        { path: 'src/a.ts', content: 'a' },
        { path: 'src/b.ts', content: 'b' },
        { path: 'package.json', content: '{}' },
        { path: 'src/c.ts', content: 'c' },
      ],
    })) as MultiFileBatchResult

    expect(result.ok).toBe(true)
    expect(batchWaves).toHaveLength(3)
    expect(batchWaves[0]!.map((t) => t.path)).toEqual([
      '/workspace/src/a.ts',
      '/workspace/src/b.ts',
    ])
    expect(batchWaves[1]!.map((t) => t.path)).toEqual(['/workspace/package.json'])
    expect(batchWaves[2]!.map((t) => t.path)).toEqual(['/workspace/src/c.ts'])
    // Barrier package.json started only after wave 0 finished, and finished before src/c.ts started.
    expect(order.indexOf('end:src/a.ts')).toBeLessThan(order.indexOf('start:package.json'))
    expect(order.indexOf('end:src/b.ts')).toBeLessThan(order.indexOf('start:package.json'))
    expect(order.indexOf('end:package.json')).toBeLessThan(order.indexOf('start:src/c.ts'))
  })

  it('supports cancellation with partial completion', async () => {
    const controller = new AbortController()
    const writeFile: Pick<AITool, 'execute'> = {
      async execute(input) {
        const { path } = input as { path: string }
        if (path === 'src/one.ts') controller.abort()
        return { ok: true, totalLines: 1 }
      },
    }
    const [writeFiles] = createMultiFileTools({
      writeFile,
      projectRoot: '/workspace',
      isBarrierPath: () => true,
      getSignal: () => controller.signal,
    })

    const result = (await writeFiles!.execute({
      files: [
        { path: 'src/one.ts', content: '1' },
        { path: 'src/two.ts', content: '2' },
      ],
    })) as MultiFileBatchResult

    expect(result.ok).toBe(false)
    expect(result.applied).toBe(1)
    expect(result.skipped).toBe(1)
    expect(result.results[0]).toMatchObject({ status: 'applied' })
    expect(result.results[1]).toMatchObject({
      status: 'skipped',
      error: expect.objectContaining({ code: 'CANCELLED' }),
    })
  })

  it('enforces strict input validation (count, non-empty replacements, unknown keys, payload cap)', async () => {
    const spy = vi.fn().mockResolvedValue({ ok: true })
    const [writeFiles, editFiles] = createMultiFileTools({
      writeFile: { execute: spy },
      editFile: { execute: spy },
    })

    expect(await writeFiles!.execute({ files: [] })).toEqual({
      error: expect.stringContaining('1 to 8'),
    })
    expect(
      await writeFiles!.execute({
        files: Array.from({ length: MAX_BATCH_WRITE_FILES + 1 }, (_, i) => ({
          path: `f${i}.ts`,
          content: 'x',
        })),
      }),
    ).toEqual({ error: expect.stringContaining(`at most ${MAX_BATCH_WRITE_FILES}`) })
    expect(
      await writeFiles!.execute({
        files: [{ path: 'a.ts', content: 'x', extra: true }],
      }),
    ).toEqual({ error: expect.stringContaining('unexpected property "extra"') })
    expect(
      await writeFiles!.execute({
        files: [{ path: 'a.ts', content: 'x'.repeat(MAX_BATCH_WRITE_CHARS + 1) }],
      }),
    ).toEqual({ error: expect.stringContaining(`exceeds ${MAX_BATCH_WRITE_CHARS}`) })
    expect(
      await editFiles!.execute({
        files: [{ path: 'a.ts', replacements: [] }],
      }),
    ).toEqual({ error: expect.stringContaining('non-empty array') })
    expect(
      await editFiles!.execute({
        files: [{ path: 'a.ts', replacements: [{ old_string: 'a', new_string: 'b', bogus: 1 }] }],
      }),
    ).toEqual({ error: expect.stringContaining('unexpected property "bogus"') })
    expect(spy).not.toHaveBeenCalled()
  })

  it('preserves host *Note advisories and maps held/not_run results to blocked', async () => {
    const [writeFiles] = createMultiFileTools({
      writeFile: {
        execute: vi
          .fn()
          .mockResolvedValueOnce({
            ok: true,
            lines: 4,
            unusedNote: 'Unused import foo on line 1',
            apiRestartNote: 'API restarted cleanly',
          })
          .mockResolvedValueOnce({
            held: true,
            hint: 'Hold: write delta into a new migration file instead.',
          })
          .mockResolvedValueOnce({
            status: 'not_run',
            message: 'Blocked by supplied suite guard.',
          }),
      },
    })
    const res = (await writeFiles!.execute({
      files: [
        { path: 'src/a.ts', content: 'export const a = 1\n' },
        { path: 'api/migrations/001.sql', content: 'ALTER TABLE x;' },
        { path: 'fixtures/test.spec.ts', content: 'test()' },
      ],
    })) as MultiFileBatchResult
    expect(res.ok).toBe(false)
    expect(res.applied).toBe(1)
    expect(res.blocked).toBe(2)
    expect(res.results[0]?.notes).toEqual({
      unusedNote: 'Unused import foo on line 1',
      apiRestartNote: 'API restarted cleanly',
    })
    expect(res.results[1]?.status).toBe('blocked')
    expect(res.results[1]?.error?.message).toContain('new migration file')
    expect(res.results[2]?.status).toBe('blocked')
    expect(res.results[2]?.error?.message).toContain('supplied suite guard')
  })

  it('overlaps all 8 independent files concurrently and reads them back in one batched read_file call', async () => {
    const { backend, files } = makeMemoryBackend()
    const baseTools = buildTools(backend)
    const singularWrite = baseTools.find((t) => t.name === 'write_file')!
    const readFile = baseTools.find((t) => t.name === 'read_file')!

    let inFlight = 0
    let maxInFlight = 0
    let releaseAll!: () => void
    const allStarted = new Promise<void>((resolve) => {
      releaseAll = resolve
    })

    const gatedWrite: Pick<AITool, 'execute'> = {
      async execute(input) {
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        if (inFlight === MAX_BATCH_WRITE_FILES) releaseAll()
        await allStarted
        try {
          return await singularWrite.execute(input)
        } finally {
          inFlight--
        }
      },
    }

    const [writeFiles] = createMultiFileTools({
      writeFile: gatedWrite,
      projectRoot: '/workspace',
    })

    const batch = Array.from({ length: MAX_BATCH_WRITE_FILES }, (_, i) => ({
      path: `src/mod-${i}.ts`,
      content: `export const mod${i} = ${i}\n`,
    }))

    const writeResult = (await writeFiles!.execute({ files: batch })) as MultiFileBatchResult
    expect(maxInFlight).toBe(MAX_BATCH_WRITE_FILES)
    expect(writeResult.ok).toBe(true)
    expect(writeResult.applied).toBe(MAX_BATCH_WRITE_FILES)
    expect(writeResult.results.map((r) => [r.index, r.path, r.status])).toEqual(
      batch.map((entry, idx) => [idx, entry.path, 'applied']),
    )

    const readResult = (await readFile.execute({
      paths: batch.map((entry) => entry.path),
    })) as { files: Array<{ path: string; content?: string }> }
    expect(readResult.files).toHaveLength(MAX_BATCH_WRITE_FILES)
    for (let i = 0; i < MAX_BATCH_WRITE_FILES; i++) {
      expect(files.get(`/workspace/src/mod-${i}.ts`)).toBe(`export const mod${i} = ${i}\n`)
      expect(readResult.files[i]?.content).toContain(`export const mod${i} = ${i}`)
    }
  })

  it('executes dependent edits on duplicate canonical paths in order and honors pre-abort cancellation', async () => {
    const { backend, files } = makeMemoryBackend({
      '/workspace/src/pipeline.ts': 'export const stage = "draft"\n',
      '/workspace/src/peer.ts': 'export const peer = 1\n',
    })
    const baseTools = buildTools(backend)
    const singularEdit = baseTools.find((t) => t.name === 'edit_file')!
    const events: string[] = []
    const trackedEdit: Pick<AITool, 'execute'> = {
      async execute(input) {
        const { path } = input as { path: string }
        events.push(`start:${path}`)
        const res = await singularEdit.execute(input)
        events.push(`end:${path}`)
        return res
      },
    }

    const [editFiles] = createMultiFileTools({
      editFile: trackedEdit,
      projectRoot: '/workspace',
    })

    // Entry 2 depends on the exact string produced by entry 0 on the same canonical path.
    const editResult = (await editFiles!.execute({
      files: [
        {
          path: 'src/pipeline.ts',
          replacements: [{ old_string: '"draft"', new_string: '"staged"' }],
        },
        {
          path: 'src/peer.ts',
          replacements: [{ old_string: 'peer = 1', new_string: 'peer = 2' }],
        },
        {
          path: './src/../src/pipeline.ts',
          replacements: [{ old_string: '"staged"', new_string: '"published"' }],
        },
      ],
    })) as MultiFileBatchResult

    expect(editResult.ok).toBe(true)
    expect(editResult.applied).toBe(3)
    expect(files.get('/workspace/src/pipeline.ts')).toBe('export const stage = "published"\n')
    expect(files.get('/workspace/src/peer.ts')).toBe('export const peer = 2\n')
    expect(events.indexOf('end:src/pipeline.ts')).toBeLessThan(
      events.indexOf('start:./src/../src/pipeline.ts'),
    )

    // Pre-aborted signal skips every entry without invoking child tools.
    const controller = new AbortController()
    controller.abort()
    const spy = vi.fn().mockResolvedValue({ ok: true })
    const [cancelledWrite] = createMultiFileTools({
      writeFile: { execute: spy },
      projectRoot: '/workspace',
      getSignal: () => controller.signal,
    })
    const cancelRes = (await cancelledWrite!.execute({
      files: [
        { path: 'src/x.ts', content: 'x' },
        { path: 'src/y.ts', content: 'y' },
      ],
    })) as MultiFileBatchResult
    expect(cancelRes.ok).toBe(false)
    expect(cancelRes.skipped).toBe(2)
    expect(cancelRes.results.every((r) => r.error?.code === 'CANCELLED')).toBe(true)
    expect(spy).not.toHaveBeenCalled()
  })

  it('demonstrates a sequential dependency fixture where uncoordinated batching produces wrong output', async () => {
    const { backend, files } = makeMemoryBackend()
    const baseTools = buildTools(backend)
    const writeFile = baseTools.find((t) => t.name === 'write_file')!
    const readFile = baseTools.find((t) => t.name === 'read_file')!

    // Step 1 produces a manifest containing a computed export symbol that Step 2 must read
    // before Step 3 can author a valid consumer module.
    const generateManifest = async (): Promise<void> => {
      await new Promise((r) => setTimeout(r, 15))
      await writeFile.execute({
        path: 'src/generated-routes.json',
        content: JSON.stringify({ exportName: 'handleCatalogV2', route: '/api/v2/catalog' }),
      })
    }

    // Incorrectly batching the read concurrently with manifest generation fails to observe the file.
    const [, prematureRead] = await Promise.all([
      generateManifest(),
      readFile.execute({ path: 'src/generated-routes.json' }) as Promise<{
        content?: string
        error?: string
      }>,
    ])
    expect(prematureRead.error).toBeDefined()

    // Proper sequential dependency order: generate -> read -> write dependent consumer.
    const afterGenerate = (await readFile.execute({ path: 'src/generated-routes.json' })) as {
      content?: string
    }
    const parsed = JSON.parse(afterGenerate.content!) as { exportName: string; route: string }
    await writeFile.execute({
      path: 'src/consumer.ts',
      content: `import { ${parsed.exportName} } from './handlers.js'\nexport const route = '${parsed.route}'\n`,
    })
    expect(files.get('/workspace/src/consumer.ts')).toContain('handleCatalogV2')
    expect(files.get('/workspace/src/consumer.ts')).toContain('/api/v2/catalog')
  })

  it('isolates a thrown sibling error while distinct siblings complete and subsequent same-path aliases skip cleanly', async () => {
    const { backend, files } = makeMemoryBackend()
    const baseTools = buildTools(backend)
    const singularWrite = baseTools.find((t) => t.name === 'write_file')!
    const [writeFiles] = createMultiFileTools({
      writeFile: {
        async execute(input) {
          const { path } = input as { path: string }
          if (path === 'src/failing.ts') throw new Error('simulated I/O failure')
          return singularWrite.execute(input)
        },
      },
      projectRoot: '/workspace',
    })

    const result = (await writeFiles!.execute({
      files: [
        { path: 'src/failing.ts', content: 'v1' },
        { path: 'src/sibling-ok.ts', content: 'export const ok = true\n' },
        { path: './src/../src/failing.ts', content: 'v2' },
      ],
    })) as MultiFileBatchResult

    expect(result.ok).toBe(false)
    expect(result.applied).toBe(1)
    expect(result.failed).toBe(1)
    expect(result.skipped).toBe(1)
    expect(result.results[0]).toMatchObject({
      status: 'failed',
      error: expect.objectContaining({ code: 'THROWN_ERROR' }),
    })
    expect(result.results[1]).toMatchObject({ status: 'applied', path: 'src/sibling-ok.ts' })
    expect(result.results[2]).toMatchObject({
      status: 'skipped',
      error: expect.objectContaining({ code: 'PRIOR_PATH_FAILURE' }),
    })
    expect(files.get('/workspace/src/sibling-ok.ts')).toBe('export const ok = true\n')
    expect(files.has('/workspace/src/failing.ts')).toBe(false)
    expect(JSON.stringify(result)).not.toContain('\u2014')
  })

  it('returns an immediate nested-files schema correction on malformed top-level path input and keeps examples valid against the strict validator', async () => {
    const spy = vi.fn().mockResolvedValue({ ok: true, totalLines: 1 })
    const [writeFiles, editFiles] = createMultiFileTools({
      writeFile: { execute: spy },
      editFile: { execute: spy },
      projectRoot: '/workspace',
    })

    // Exact Episode 9 malformed shape: top-level `path` beside replacement objects in `files`.
    const topPathRes = (await editFiles!.execute({
      path: '/workspace/my-app/.env.example',
      files: [{ old_string: 'PORT=4173', new_string: 'PORT=5173' }],
    })) as { error: string }
    expect(topPathRes.error).toContain('unexpected top-level property "path"')
    expect(topPathRes.error).toContain(
      'nest "path" and "replacements" inside each entry of "files"',
    )
    expect(topPathRes.error).toContain('"files":[{"path":')
    expect(topPathRes.error).not.toContain('\u2014')

    // Singular edit_file payload sent to edit_files.
    const singularRes = (await editFiles!.execute({
      path: 'src/a.ts',
      old_string: 'a',
      new_string: 'b',
    })) as { error: string }
    expect(singularRes.error).toContain('unexpected top-level property "path"')
    expect(singularRes.error).toContain('"replacements":[')
    expect(singularRes.error).not.toContain('\u2014')

    // old_string placed directly on files[0] instead of nested under replacements.
    const flatEntryRes = (await editFiles!.execute({
      files: [{ path: 'src/a.ts', old_string: 'a', new_string: 'b' }],
    })) as { error: string }
    expect(flatEntryRes.error).toContain('nest "old_string"/"new_string" inside "replacements"')
    expect(flatEntryRes.error).not.toContain('\u2014')

    // Symmetric top-level `path` correction on write_files.
    const writeTopPathRes = (await writeFiles!.execute({
      path: 'src/a.ts',
      content: 'export const a = 1\n',
    })) as { error: string }
    expect(writeTopPathRes.error).toContain('unexpected top-level property "path"')
    expect(writeTopPathRes.error).toContain('"files":[{"path":')
    expect(writeTopPathRes.error).not.toContain('\u2014')
    expect(spy).not.toHaveBeenCalled()

    // Extract the JSON example from the error hint AND from MULTI_FILE_TOOL_SCHEMAS.edit_files
    // and execute both against the real strict validator to prove 100% consistency.
    const errJsonMatch = /(\{"files":\[.*\]\})/.exec(topPathRes.error)
    expect(errJsonMatch).not.toBeNull()
    const fromErr = (await editFiles!.execute(
      JSON.parse(errJsonMatch![1]!),
    )) as MultiFileBatchResult
    expect(fromErr.ok).toBe(true)
    expect(fromErr.applied).toBe(2)

    const descJsonMatch = /`(\{"files":\[.*?\]\})`/.exec(
      MULTI_FILE_TOOL_SCHEMAS.edit_files.description,
    )
    expect(descJsonMatch).not.toBeNull()
    const fromDesc = (await editFiles!.execute(
      JSON.parse(descJsonMatch![1]!),
    )) as MultiFileBatchResult
    expect(fromDesc.ok).toBe(true)
    expect(fromDesc.applied).toBe(2)
  })

  it('propagates post-format excerpts, revisions, and structured failure metadata across formatter-reordered imports, wrapped calls, shifted edits, ambiguous matches, and concurrent mutations with per-file atomicity', async () => {
    const initialImportsFile = [
      "import { resilientSummarizer, SUMMARY_MAX_WORDS, validateSummaryText } from '../site-hooks.js'",
      '',
      'export const cap = SUMMARY_MAX_WORDS',
      '',
    ].join('\n')
    const initialWrappedFile = [
      'export function checkAll(slug: string, count: number) {',
      '  const a = report(slug)',
      '  const b = report(slug)',
      '  check(',
      '    18,',
      '    `slug=${slug} count=${count}`,',
      '  )',
      '  check(',
      '    21,',
      '    `index=${count} slug=${slug}`,',
      '  )',
      '  return a + b',
      '}',
      '',
    ].join('\n')
    const initialGoodFile = [
      "import { z, a } from './order.js'",
      'export const val = callFn(1, 2)',
      '',
    ].join('\n')

    const { backend, files } = makeMemoryBackend({
      '/workspace/src/imports.ts': initialImportsFile,
      '/workspace/src/wrapped.ts': initialWrappedFile,
      '/workspace/src/good.ts': initialGoodFile,
    })

    const onAfterWrite = async (targetPath: string): Promise<void> => {
      const text = files.get(targetPath)
      if (!text) return
      files.set(
        targetPath,
        text
          .replace("import { z, a } from './order.js'", "import { a, z } from './order.js'")
          .replace('export const val = callFn(1, 3)', 'export const val = callFn(\n  1,\n  3,\n)'),
      )
    }

    const tools = buildTools(backend, { multiFileTools: true, onAfterWrite })
    const editFiles = tools.find((t) => t.name === 'edit_files')!

    // Batch combining:
    // [0] healthy file whose post-write formatter sorts imports & wraps the edited call
    // [1] formatter-reordered import failure (Episode 4)
    // [2] multiple wrapped-call failures + ambiguous repeated fragment in one file (Episodes 6 & 7)
    const result = (await editFiles.execute({
      files: [
        {
          path: 'src/good.ts',
          expected_revision: computeContentRevision(initialGoodFile),
          replacements: [{ old_string: 'callFn(1, 2)', new_string: 'callFn(1, 3)' }],
        },
        {
          path: 'src/imports.ts',
          replacements: [
            {
              old_string:
                "import { SUMMARY_MAX_WORDS, resilientSummarizer, validateSummaryText } from '../site-hooks.js'",
              new_string:
                "import { SUMMARY_MAX_WORDS, validateSummaryText } from '../site-hooks.js'",
            },
            {
              old_string: 'export const cap = SUMMARY_MAX_WORDS',
              new_string: 'export const cap = SUMMARY_MAX_WORDS + 1',
            },
          ],
        },
        {
          path: 'src/wrapped.ts',
          replacements: [
            {
              old_string: '  return a + b',
              new_string: '  return a + b + 1',
            },
            {
              old_string: '  check(18, `slug=${slug} count=${count}`)',
              new_string: '  check(19, `slug=${slug} count=${count}`)',
            },
            {
              old_string: '  check(21, `index=${count} slug=${slug}`)',
              new_string: '  check(22, `index=${count} slug=${slug}`)',
            },
          ],
        },
      ],
    })) as MultiFileBatchResult

    expect(result.ok).toBe(false)
    expect(result.applied).toBe(1)
    expect(result.failed).toBe(2)

    // File 0 succeeded and returned post-format revision + formatted flag + exact wrapped excerpt.
    const goodRes = result.results[0]!
    expect(goodRes.status).toBe('applied')
    expect(goodRes.formatted).toBe(true)
    expect(goodRes.revision).toBe(computeContentRevision(files.get('/workspace/src/good.ts')!))
    expect(goodRes.excerpt).toContain("1: import { a, z } from './order.js'")
    expect(goodRes.excerpt).toContain('2: export const val = callFn(')

    // File 1 failed atomically on replacementIndex 0 (reordered import), leaving disk byte-identical.
    const impRes = result.results[1]!
    expect(impRes.status).toBe('failed')
    expect(impRes.revision).toBe(computeContentRevision(initialImportsFile))
    expect(impRes.error).toMatchObject({
      code: 'REPLACEMENT_FAILED',
      replacementIndex: 0,
      reason: 'not_found',
      actualLineRange: { start: 1, end: 1 },
    })
    expect(impRes.error?.actualSnippet).toContain(
      "1: import { resilientSummarizer, SUMMARY_MAX_WORDS, validateSummaryText } from '../site-hooks.js'",
    )
    expect(files.get('/workspace/src/imports.ts')).toBe(initialImportsFile)

    // File 2 failed atomically on replacementIndex 1 and 2 (wrapped calls); replacement 0 did NOT land.
    const wrapRes = result.results[2]!
    expect(wrapRes.status).toBe('failed')
    expect(wrapRes.revision).toBe(computeContentRevision(initialWrappedFile))
    expect(wrapRes.error?.replacementIndex).toBe(1)
    expect(wrapRes.error?.failures).toHaveLength(2)
    expect(wrapRes.error?.failures?.[0]).toMatchObject({
      replacementIndex: 1,
      reason: 'not_found',
    })
    expect(wrapRes.error?.failures?.[0]?.actualSnippet).toContain('4:   check(')
    expect(wrapRes.error?.failures?.[1]).toMatchObject({
      replacementIndex: 2,
      reason: 'not_found',
    })
    expect(wrapRes.error?.failures?.[1]?.actualSnippet).toContain('8:   check(')
    expect(files.get('/workspace/src/wrapped.ts')).toBe(initialWrappedFile)

    // Ambiguous repeated fragment + concurrent source mutation via stale expected_revision:
    const postGoodRev = goodRes.revision!
    files.set('/workspace/src/good.ts', `${files.get('/workspace/src/good.ts')}// external write\n`)
    const mutatedGoodContent = files.get('/workspace/src/good.ts')!

    const guardRes = (await editFiles.execute({
      files: [
        {
          path: 'src/wrapped.ts',
          replacements: [{ old_string: 'report(slug)', new_string: 'report(slug, 1)' }],
        },
        {
          path: 'src/good.ts',
          expected_revision: postGoodRev,
          replacements: [{ old_string: '1,', new_string: '10,' }],
        },
        {
          path: './src/good.ts',
          replacements: [{ old_string: '3,', new_string: '30,' }],
        },
      ],
    })) as MultiFileBatchResult

    expect(guardRes.ok).toBe(false)
    expect(guardRes.failed).toBe(2)
    expect(guardRes.skipped).toBe(1)
    expect(guardRes.results[0]?.error).toMatchObject({
      code: 'AMBIGUOUS_MATCH',
      reason: 'ambiguous',
      replacementIndex: 0,
      matchCount: 2,
      matchLines: [2, 3],
    })
    expect(guardRes.results[0]?.error?.actualSnippet).toContain('2:   const a = report(slug)')
    expect(guardRes.results[1]?.error).toMatchObject({
      code: 'STALE_REVISION',
      reason: 'stale_revision',
      expectedRevision: postGoodRev,
      actualRevision: computeContentRevision(mutatedGoodContent),
    })
    expect(guardRes.results[2]).toMatchObject({
      status: 'skipped',
      error: expect.objectContaining({ code: 'PRIOR_PATH_FAILURE' }),
    })
    // Both files stay byte-identical on disk.
    expect(files.get('/workspace/src/wrapped.ts')).toBe(initialWrappedFile)
    expect(files.get('/workspace/src/good.ts')).toBe(mutatedGoodContent)
    expect(JSON.stringify(result)).not.toContain('\u2014')
    expect(JSON.stringify(guardRes)).not.toContain('\u2014')
  })

  it('accepts replacement, oldString, newString, replaceAll, empty deletions, and identical aliases in edit_files', async () => {
    const { backend, files } = makeMemoryBackend({
      '/workspace/src/a.ts': 'const a = 1\nconst drop = true\n',
      '/workspace/src/b.ts': 'x + x\n',
    })
    const revA = computeContentRevision(files.get('/workspace/src/a.ts')!)
    const tools = buildTools(backend, { multiFileTools: true })
    const editFiles = tools.find((t) => t.name === 'edit_files')!

    const result = (await editFiles.execute({
      files: [
        {
          path: 'src/a.ts',
          expectedRevision: revA,
          replacements: [
            { old_string: 'a = 1', replacement: 'a = 2' },
            { oldString: 'const drop = true\n', replacement: '' },
          ],
        },
        {
          path: 'src/b.ts',
          replacements: [
            {
              old_string: 'x',
              oldString: 'x',
              new_string: 'y',
              replacement: 'y',
              replace_all: true,
              replaceAll: true,
            },
          ],
        },
      ],
    })) as MultiFileBatchResult

    expect(result.ok).toBe(true)
    expect(result.applied).toBe(2)
    expect(files.get('/workspace/src/a.ts')).toBe('const a = 2\n')
    expect(files.get('/workspace/src/b.ts')).toBe('y + y\n')
  })

  it('fails closed with zero disk writes across the entire edit_files batch when any entry has conflicting aliases', async () => {
    const { backend, files } = makeMemoryBackend({
      '/workspace/src/a.ts': 'export const a = 1\n',
      '/workspace/src/b.ts': 'export const b = 2\n',
    })
    const writeSpy = vi.spyOn(backend, 'writeFile')
    const tools = buildTools(backend, { multiFileTools: true })
    const editFiles = tools.find((t) => t.name === 'edit_files')!

    const cases: Array<[Record<string, unknown>, string[]]> = [
      [
        {
          files: [
            { path: 'src/a.ts', replacements: [{ old_string: 'a = 1', replacement: 'a = 9' }] },
            {
              path: 'src/b.ts',
              replacements: [{ old_string: 'b = 2', new_string: 'b = 3', replacement: 'b = 4' }],
            },
          ],
        },
        ['"new_string"', '"replacement"'],
      ],
      [
        {
          files: [
            { path: 'src/a.ts', replacements: [{ old_string: 'a = 1', replacement: 'a = 9' }] },
            {
              path: 'src/b.ts',
              replacements: [{ old_string: 'b = 2', oldString: 'b = 20', new_string: 'b = 3' }],
            },
          ],
        },
        ['"old_string"', '"oldString"'],
      ],
      [
        {
          files: [
            { path: 'src/a.ts', replacements: [{ old_string: 'a = 1', replacement: 'a = 9' }] },
            {
              path: 'src/b.ts',
              replacements: [
                { old_string: 'b = 2', replacement: 'b = 3', replace_all: true, replaceAll: false },
              ],
            },
          ],
        },
        ['"replace_all"', '"replaceAll"'],
      ],
      [
        {
          files: [
            {
              path: 'src/a.ts',
              expected_revision: 'r1',
              expectedRevision: 'r2',
              replacements: [{ old_string: 'a = 1', replacement: 'a = 9' }],
            },
          ],
        },
        ['"expected_revision"', '"expectedRevision"'],
      ],
    ]

    for (const [payload, expectedKeys] of cases) {
      const res = (await editFiles.execute(payload)) as { error?: string }
      expect(res.error).toContain('Nothing changed')
      for (const key of expectedKeys) expect(res.error).toContain(key)
      expect(res.error).not.toContain('\u2014')
    }

    expect(writeSpy).not.toHaveBeenCalled()
    expect(files.get('/workspace/src/a.ts')).toBe('export const a = 1\n')
    expect(files.get('/workspace/src/b.ts')).toBe('export const b = 2\n')
  })

  it('gives nested-files schema guidance for misplaced replacement aliases and preserves stale_revision with replacement', async () => {
    const { backend, files } = makeMemoryBackend({
      '/workspace/src/a.ts': 'export const a = 1\n',
    })
    const initialRev = computeContentRevision(files.get('/workspace/src/a.ts')!)
    const tools = buildTools(backend, { multiFileTools: true })
    const editFiles = tools.find((t) => t.name === 'edit_files')!

    const misplacedTop = (await editFiles.execute({
      path: 'src/a.ts',
      old_string: 'a = 1',
      replacement: 'a = 2',
    })) as { error?: string }
    expect(misplacedTop.error).toContain('nest "path" and "replacements"')
    expect(misplacedTop.error).not.toContain('\u2014')

    const misplacedEntry = (await editFiles.execute({
      files: [{ path: 'src/a.ts', old_string: 'a = 1', replacement: 'a = 2' }],
    })) as { error?: string }
    expect(misplacedEntry.error).toContain('nest "old_string"/"new_string" inside "replacements"')
    expect(misplacedEntry.error).not.toContain('\u2014')

    // Simulate formatter rewrite on disk before edit_files runs with replacement.
    files.set('/workspace/src/a.ts', 'export const a = 1;\n')
    const staleRes = (await editFiles.execute({
      files: [
        {
          path: 'src/a.ts',
          expected_revision: initialRev,
          replacements: [{ old_string: 'a = 1', replacement: 'a = 2' }],
        },
      ],
    })) as MultiFileBatchResult
    expect(staleRes.ok).toBe(false)
    expect(staleRes.results[0]?.error).toMatchObject({
      code: 'STALE_REVISION',
      reason: 'stale_revision',
      expectedRevision: initialRev,
    })
    expect(files.get('/workspace/src/a.ts')).toBe('export const a = 1;\n')
  })

  it('applies nested aliases normalized via normalizeToolInput and still fails closed with zero writes on conflicting nested aliases', async () => {
    const { backend, files } = makeMemoryBackend({
      '/workspace/src/a.ts': 'export const a = 1\n',
      '/workspace/src/b.ts': 'export const b = 2\n',
    })
    const writeSpy = vi.spyOn(backend, 'writeFile')
    const revA = computeContentRevision(files.get('/workspace/src/a.ts')!)
    const tools = buildTools(backend, { multiFileTools: true })
    const editFiles = tools.find((t) => t.name === 'edit_files')!

    const preNormalized = normalizeToolInput(MULTI_FILE_TOOL_SCHEMAS.edit_files, {
      files: [
        {
          path: 'src/a.ts',
          expectedRevision: revA,
          replacements: [{ oldString: 'a = 1', replacement: 'a = 42' }],
        },
      ],
    })
    const normFiles = preNormalized.input.files as Array<Record<string, unknown>>
    const normReps = normFiles[0]?.replacements as Array<Record<string, unknown>>
    expect(normFiles[0]?.expected_revision).toBe(revA)
    expect(normReps[0]?.old_string).toBe('a = 1')
    expect(normReps[0]?.new_string).toBe('a = 42')

    const applied = (await editFiles.execute(preNormalized.input)) as MultiFileBatchResult
    expect(applied.ok).toBe(true)
    expect(applied.applied).toBe(1)
    expect(files.get('/workspace/src/a.ts')).toBe('export const a = 42\n')

    writeSpy.mockClear()
    const conflictNormalized = normalizeToolInput(MULTI_FILE_TOOL_SCHEMAS.edit_files, {
      files: [
        { path: 'src/a.ts', replacements: [{ old_string: 'a = 42', replacement: 'a = 99' }] },
        {
          path: 'src/b.ts',
          replacements: [{ oldString: 'b = 2', newString: 'b = 3', replacement: 'b = 4' }],
        },
      ],
    })
    const rejected = (await editFiles.execute(conflictNormalized.input)) as { error?: string }
    expect(rejected.error).toContain('Nothing changed')
    expect(rejected.error).toContain('"newString"')
    expect(rejected.error).toContain('"replacement"')
    expect(rejected.error).not.toContain('\u2014')
    expect(writeSpy).not.toHaveBeenCalled()
    expect(files.get('/workspace/src/a.ts')).toBe('export const a = 42\n')
    expect(files.get('/workspace/src/b.ts')).toBe('export const b = 2\n')
  })
})
