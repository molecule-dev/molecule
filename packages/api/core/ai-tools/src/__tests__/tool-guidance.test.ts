import { describe, expect, it } from 'vitest'

import { MULTI_FILE_TOOL_SCHEMAS } from '../multi-file-tools.js'
import { TOOL_SCHEMAS } from '../schemas.js'
import { createDeferredToolCatalog } from '../tool-catalog.js'
import { buildTools } from '../tools.js'
import type { ExecutionBackend } from '../types.js'

/**
 * Tool schemas are the primary contract models read when choosing between
 * multi-file batch calls and single-file scalar calls. Keep them compact,
 * example-backed, em-dash-free, and free of benchmark-specific strings.
 *
 * @module
 */

function collectStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') {
    out.push(value)
  } else if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out)
  } else if (value && typeof value === 'object') {
    for (const entry of Object.values(value as Record<string, unknown>)) {
      collectStrings(entry, out)
    }
  }
  return out
}

function makeStubBackend(): ExecutionBackend {
  return {
    projectRoot: '/workspace',
    async readFile() {
      return ''
    },
    async writeFile() {},
    async deleteFile() {},
    async readDir() {
      return []
    },
    async run() {
      return { stdout: '', stderr: '', exitCode: 0 }
    },
  }
}

describe('tool schemas prioritize multi-file ergonomics while keeping scalar forms clear', () => {
  it('places read_file first in TOOL_SCHEMAS with paths before path and a compact batch example', () => {
    const schemaNames = Object.keys(TOOL_SCHEMAS)
    expect(schemaNames[0]).toBe('read_file')
    expect(schemaNames.indexOf('read_file')).toBeLessThan(schemaNames.indexOf('write_file'))

    const readProps = Object.keys(TOOL_SCHEMAS.read_file!.parameters.properties ?? {})
    expect(readProps[0]).toBe('paths')
    expect(readProps).toContain('path')
    expect(TOOL_SCHEMAS.read_file!.description).toContain('{"paths":["src/a.ts","src/b.ts"]}')
    expect(TOOL_SCHEMAS.read_file!.description).toContain('read_molecule_doc')
    expect(TOOL_SCHEMAS.read_file!.description).toContain('find_package')
    expect(TOOL_SCHEMAS.read_file!.description).toMatch(/already in context/i)
  })

  it('gives multi-file schemas true multi-file (2+) examples rather than single-file examples', () => {
    const writeFilesDesc = MULTI_FILE_TOOL_SCHEMAS.write_files.description
    const writeFilesParamDesc = (
      MULTI_FILE_TOOL_SCHEMAS.write_files.parameters.properties?.files as { description?: string }
    ).description!
    const editFilesDesc = MULTI_FILE_TOOL_SCHEMAS.edit_files.description
    const editFilesParamDesc = (
      MULTI_FILE_TOOL_SCHEMAS.edit_files.parameters.properties?.files as { description?: string }
    ).description!

    for (const [label, text] of [
      ['write_files.description', writeFilesDesc],
      ['write_files.files.description', writeFilesParamDesc],
      ['edit_files.description', editFilesDesc],
      ['edit_files.files.description', editFilesParamDesc],
      ['write_file.description', TOOL_SCHEMAS.write_file!.description],
      ['edit_file.description', TOOL_SCHEMAS.edit_file!.description],
    ] as const) {
      expect(text, `${label} must show at least two files in its batch example`).toContain(
        '"src/a.ts"',
      )
      expect(text, `${label} must show a second file in its batch example`).toContain('"src/b.ts"')
    }

    expect(writeFilesDesc).toContain('write_file')
    expect(editFilesDesc).toContain('edit_file')
    expect(TOOL_SCHEMAS.write_file!.description).toContain('write_files')
    expect(TOOL_SCHEMAS.edit_file!.description).toContain('edit_files')
  })

  it.each(['write_file', 'edit_file', 'read_file'])(
    '%s says independent calls go in ONE response',
    (name) => {
      expect(TOOL_SCHEMAS[name]?.description).toContain('Independent calls go in ONE response')
    },
  )

  it.each(['write_files', 'edit_files'] as const)(
    '%s reinforces BOTH multi-file payloads and parallel independent calls in ONE response',
    (name) => {
      const desc = MULTI_FILE_TOOL_SCHEMAS[name].description
      expect(desc).toContain('Independent calls go in ONE response')
      expect(desc).toContain('unrelated file reads')
      expect(desc).toContain('package lookups')
    },
  )

  it('write_file keeps parallel different-paths guidance for scalar writes', () => {
    expect(TOOL_SCHEMAS.write_file?.description).toContain('different paths')
  })

  it('edit_file documents its two input forms as mutually exclusive', () => {
    const schema = TOOL_SCHEMAS.edit_file!
    expect(schema.description).toMatch(/exactly ONE edit form/i)
    expect(schema.description).toContain('never both')
    const properties = schema.parameters.properties ?? {}
    expect(properties.old_string).toBeDefined()
    expect(properties.new_string).toBeDefined()
    // `replacements` cannot stay required: the single top-level pair is a
    // documented, supported form with no array at all.
    expect(schema.parameters.required).toEqual(['path'])
  })

  it('exec_command advises against unbounded recursive node_modules grep and points to read_molecule_doc and check', () => {
    const desc = TOOL_SCHEMAS.exec_command!.description
    expect(desc).toContain('grep -r')
    expect(desc).toContain('node_modules')
    expect(desc).toContain('read_molecule_doc')
    expect(desc).toContain('view: "types"')
    expect(desc).toContain('view: "search"')
    expect(desc).toContain('check')
    expect(desc).not.toContain('\u2014')
  })

  it('keeps all provider-facing tool schemas free of em-dashes and benchmark-specific artifacts', () => {
    const tools = buildTools(makeStubBackend(), { multiFileTools: true })
    const catalog = createDeferredToolCatalog({
      available: () => tools,
      initialNames: new Set(['write_files', 'edit_files', 'read_file', 'write_file', 'edit_file']),
    })
    const allSchemas = [
      ...Object.values(TOOL_SCHEMAS),
      ...Object.values(MULTI_FILE_TOOL_SCHEMAS),
      ...catalog.select().map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      })),
    ]
    for (const schema of allSchemas) {
      for (const text of collectStrings(schema)) {
        expect(text, `em-dash in ${schema.name}`).not.toContain('\u2014')
        expect(text, `benchmark path in ${schema.name}`).not.toContain('SELECTORS.md')
      }
    }
  })
})
