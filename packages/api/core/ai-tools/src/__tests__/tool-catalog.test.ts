import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { createLocalBackend } from '../backends/local.js'
import {
  createDeferredToolCatalog,
  orderToolsBatchFirst,
  PREFERRED_BATCH_TOOL_ORDER,
} from '../tool-catalog.js'
import { buildTools } from '../tools.js'

describe('deferred tool catalog with real filesystem tools', () => {
  it('loads schemas without effects, appends stably and restores names across turns', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'molecule-tool-catalog-'))
    try {
      await writeFile(join(dir, 'input.txt'), 'original')
      const tools = buildTools(createLocalBackend(dir))
      let saved: string[] = []
      const options = {
        available: () => tools,
        initialNames: new Set(['read_file']),
        onLoad: (names: string[]) => {
          saved = names
        },
      }
      const catalog = createDeferredToolCatalog(options)
      expect(catalog.select().map((tool) => tool.name)).toEqual(['read_file', 'load_tools'])
      const prefix = JSON.stringify(catalog.select())
      await catalog.loader.execute({ names: ['write_file'] })
      expect(await readFile(join(dir, 'input.txt'), 'utf8')).toBe('original')
      expect(JSON.stringify(catalog.select().slice(0, 2))).toBe(prefix)
      await catalog
        .select()
        .find((tool) => tool.name === 'write_file')!
        .execute({
          path: 'result.txt',
          content: 'actual file effect',
        })
      expect(await readFile(join(dir, 'result.txt'), 'utf8')).toBe('actual file effect')
      await catalog.loader.execute({ names: ['edit_file', 'write_file'] })
      expect(catalog.select().map((tool) => tool.name)).toEqual([
        'read_file',
        'load_tools',
        'write_file',
        'edit_file',
      ])
      const restored = createDeferredToolCatalog({ ...options, loadedNames: saved })
      expect(restored.select().map((tool) => tool.name)).toEqual(
        catalog.select().map((tool) => tool.name),
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('never loads a mode-denied tool or retains it after permission changes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'molecule-tool-catalog-'))
    try {
      const tools = buildTools(createLocalBackend(dir))
      let allowed = tools.filter((tool) => tool.name === 'read_file')
      const catalog = createDeferredToolCatalog({
        available: () => allowed,
        initialNames: new Set(),
      })
      expect(await catalog.loader.execute({ names: ['read_file', 'write_file'] })).toHaveProperty(
        'error',
      )
      expect(catalog.select().map((tool) => tool.name)).toEqual(['load_tools'])
      allowed = tools
      await catalog.loader.execute({ names: ['write_file'] })
      expect(catalog.select().some((tool) => tool.name === 'write_file')).toBe(true)
      allowed = tools.filter((tool) => tool.name === 'read_file')
      expect(catalog.select().some((tool) => tool.name === 'write_file')).toBe(false)
      expect(await catalog.loader.execute({ names: ['write_file'] })).toHaveProperty('error')
      for (const input of [null, {}, { names: [] }, { names: [1] }, { names: ['invented'] }]) {
        expect(await catalog.loader.execute(input)).toHaveProperty('error')
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('places multi-file batch tools first ahead of scalar tools while preserving authorization and disk execution', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'molecule-tool-catalog-batch-'))
    try {
      const tools = buildTools(createLocalBackend(dir), { multiFileTools: true })
      // In buildTools(), write_files and edit_files are appended after scalar tools;
      // the catalog must still present batch tools first while preserving scalar tools.
      const reordered = orderToolsBatchFirst(tools)
      expect(reordered.slice(0, PREFERRED_BATCH_TOOL_ORDER.length).map((t) => t.name)).toEqual([
        'write_files',
        'edit_files',
        'read_file',
      ])
      expect(reordered).toHaveLength(tools.length)

      const catalog = createDeferredToolCatalog({
        available: () => tools,
        // Deliberately pass scalar tools before batch tools in initialNames.
        initialNames: new Set([
          'list_files',
          'write_file',
          'edit_file',
          'write_files',
          'edit_files',
          'read_file',
        ]),
      })
      expect(catalog.select().map((t) => t.name)).toEqual([
        'write_files',
        'edit_files',
        'read_file',
        'list_files',
        'write_file',
        'edit_file',
        'load_tools',
      ])

      // Execute both a batched write_files call and a scalar write_file call on real disk.
      const writeFiles = catalog.select().find((t) => t.name === 'write_files')!
      const writeFileTool = catalog.select().find((t) => t.name === 'write_file')!
      const readFileTool = catalog.select().find((t) => t.name === 'read_file')!
      await writeFiles.execute({
        files: [
          { path: 'a.txt', content: 'alpha' },
          { path: 'b.txt', content: 'beta' },
        ],
      })
      await writeFileTool.execute({ path: 'single.txt', content: 'scalar' })
      const readRes = (await readFileTool.execute({
        paths: ['a.txt', 'b.txt', 'single.txt'],
      })) as { files: Array<{ path: string; content?: string }> }
      expect(readRes.files.map((f) => [f.path, f.content])).toEqual([
        [join(dir, 'a.txt'), 'alpha'],
        [join(dir, 'b.txt'), 'beta'],
        [join(dir, 'single.txt'), 'scalar'],
      ])

      // When a read-only mode omits write_files/edit_files from available(), select() never leaks them.
      const readOnlyCatalog = createDeferredToolCatalog({
        available: () => tools.filter((t) => t.name === 'read_file' || t.name === 'list_files'),
        initialNames: new Set(['write_files', 'edit_files', 'read_file', 'list_files']),
      })
      expect(readOnlyCatalog.select().map((t) => t.name)).toEqual([
        'read_file',
        'list_files',
        'load_tools',
      ])

      // Final provider-facing schemas preserve multi-file examples, parallel guidance, and zero em-dashes.
      const providerFacing = catalog.select()
      const byName = new Map(providerFacing.map((tool) => [tool.name, tool]))
      expect(byName.get('write_files')?.description).toContain(
        'Independent calls go in ONE response',
      )
      expect(byName.get('write_files')?.description).toContain('"src/b.ts"')
      expect(byName.get('edit_files')?.description).toContain(
        'Independent calls go in ONE response',
      )
      expect(byName.get('edit_files')?.description).toContain('"src/b.ts"')
      expect(byName.get('read_file')?.description).toContain('Independent calls go in ONE response')
      expect(byName.get('load_tools')?.description).toContain(
        'independent tool calls go in ONE response',
      )
      for (const tool of providerFacing) {
        expect(tool.description, `em-dash in ${tool.name}`).not.toContain('\u2014')
        expect(JSON.stringify(tool.parameters), `em-dash in ${tool.name} params`).not.toContain(
          '\u2014',
        )
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
