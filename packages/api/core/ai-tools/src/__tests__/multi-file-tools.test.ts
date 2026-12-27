import { describe, expect, it, vi } from 'vitest'

import type { AITool } from '@molecule/api-ai'

import {
  createMultiFileTools,
  MAX_BATCH_WRITE_CHARS,
  MAX_BATCH_WRITE_FILES,
  type MultiFileBatchResult,
  type MultiFileBatchTarget,
} from '../multi-file-tools.js'
import { buildTools } from '../tools.js'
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
})
