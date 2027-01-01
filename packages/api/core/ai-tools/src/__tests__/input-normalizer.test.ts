import { describe, expect, it, vi } from 'vitest'

import {
  guardToolExecute,
  hasEditReplacementField,
  missingParamError,
  type NormalizableSchema,
  normalizeEditReplacement,
  normalizeExpectedRevision,
  normalizeToolInput,
} from '../input-normalizer.js'
import { MULTI_FILE_TOOL_SCHEMAS } from '../multi-file-tools.js'
import { TOOL_SCHEMAS } from '../schemas.js'
import { isPlatformProofLaunch, PLATFORM_PROOF } from '../suite-overlap.js'

const exec = TOOL_SCHEMAS.exec_command as NormalizableSchema
const write = TOOL_SCHEMAS.write_file as NormalizableSchema
const rename = TOOL_SCHEMAS.rename_file as NormalizableSchema

describe('normalizeToolInput', () => {
  it('moves `cmd` onto `command` — the X0 R83 crash', () => {
    const { input, missing, aliased } = normalizeToolInput(exec, {
      cmd: 'npm test',
      timeout: 900000,
    })
    expect(input.command).toBe('npm test')
    expect(missing).toEqual([])
    expect(aliased).toContain('cmd→command')
    // Unknown keys survive — a handler ignores them, and dropping them would
    // hide what the model actually asked for.
    expect(input.timeout).toBe(900000)
  })

  it('never overwrites a parameter the model sent correctly', () => {
    const { input, aliased } = normalizeToolInput(exec, { command: 'ls', cmd: 'rm -rf /' })
    expect(input.command).toBe('ls')
    expect(aliased).toEqual([])
  })

  it('accepts the common file-path aliases', () => {
    for (const alias of ['file', 'file_path', 'filePath', 'filename']) {
      const { input, missing } = normalizeToolInput(write, { [alias]: 'a.ts', content: 'x' })
      expect(input.path, alias).toBe('a.ts')
      expect(missing, alias).toEqual([])
    }
  })

  it('accepts the content aliases a weak model reaches for', () => {
    for (const alias of ['contents', 'body', 'text', 'data']) {
      const { input } = normalizeToolInput(write, { path: 'a.ts', [alias]: 'hello' })
      expect(input.content, alias).toBe('hello')
    }
  })

  it('maps snake_case ⇄ camelCase of a declared name', () => {
    const { input, missing } = normalizeToolInput(rename, { oldPath: 'a', newPath: 'b' })
    expect(input.old_path).toBe('a')
    expect(input.new_path).toBe('b')
    expect(missing).toEqual([])
  })

  it('refuses to steal a name the same schema declares', () => {
    // `new_path` lists `new` as an alias but NOT `old_path`; an ambiguous
    // single `path` on rename_file must stay unread rather than guess.
    const { input, missing } = normalizeToolInput(rename, { path: 'a' })
    expect(input.old_path).toBeUndefined()
    expect(missing).toEqual(['old_path', 'new_path'])
  })

  it('stringifies a declared string that arrived as a number', () => {
    const { input } = normalizeToolInput(exec, { command: 42 })
    expect(input.command).toBe('42')
  })

  it('treats a blank required string as missing, except file content', () => {
    expect(normalizeToolInput(exec, { command: '   ' }).missing).toEqual(['command'])
    // An empty file is a legitimate write.
    expect(normalizeToolInput(write, { path: 'a.ts', content: '' }).missing).toEqual([])
  })

  it('survives a non-object input', () => {
    for (const raw of [null, undefined, 'npm test', 42, ['a']]) {
      const { missing } = normalizeToolInput(exec, raw)
      expect(missing, String(raw)).toEqual(['command'])
    }
  })
})

describe('missingParamError', () => {
  it('names the parameter, what was sent, and a correct call', () => {
    const message = missingParamError(exec, { cmd: 'npm test' }, ['command'])
    expect(message).toContain('exec_command needs the parameter "command"')
    expect(message).toContain('You sent: cmd')
    expect(message).toContain('{"command":"<string>"}')
    // The executor read the old TypeError as a broken tool and stopped
    // verifying; this message has to say otherwise in so many words.
    expect(message).toContain('not a broken tool')
  })
})

describe('guardToolExecute', () => {
  it('hands the handler the normalized input', async () => {
    const impl = vi.fn().mockResolvedValue({ stdout: 'ok' })
    const guarded = guardToolExecute(exec, impl)
    await guarded({ cmd: 'npm test' })
    expect(impl).toHaveBeenCalledWith(expect.objectContaining({ command: 'npm test' }))
  })

  it('lets the handler answer a missing parameter in its own better words', async () => {
    // edit_file accepts a documented older shape and gives far more useful
    // guidance than a generic message, so the guard must not pre-empt it.
    const impl = vi.fn().mockResolvedValue({ error: 're-read the file' })
    const guarded = guardToolExecute(TOOL_SCHEMAS.edit_file as NormalizableSchema, impl)
    const result = (await guarded({ path: 'a.ts' })) as { error: string }
    expect(impl).toHaveBeenCalled()
    expect(result.error).toBe('re-read the file')
  })

  it('diagnoses a THROW as the missing parameter that caused it', async () => {
    const guarded = guardToolExecute(exec, async () => {
      throw new TypeError("Cannot read properties of undefined (reading 'match')")
    })
    const result = (await guarded({ timeout: 900000 })) as { error: string }
    expect(result.error).toContain('exec_command needs the parameter "command"')
    expect(result.error).toContain('You sent: timeout')
  })

  it('turns a thrown handler error into an actionable result', async () => {
    const guarded = guardToolExecute(exec, async () => {
      throw new TypeError("Cannot read properties of undefined (reading 'match')")
    })
    const result = (await guarded({ command: 'ls' })) as { error: string }
    expect(result.error).toContain('exec_command failed')
    expect(result.error).toContain("reading 'match'")
    expect(result.error).toContain('Parameters sent: command')
  })
})

describe('secret safety', () => {
  it('redacts a thrown message before returning it to the model', async () => {
    // The guard converts a throw into a RETURNED result, so the consumer's own
    // thrown-error redaction never runs on it — it has to be redacted here.
    const guarded = guardToolExecute(exec, async () => {
      throw new Error('connect failed: API_KEY=sk-live-abcdefghijklmnop')
    })
    const result = (await guarded({ command: 'x' })) as { error: string }
    expect(result.error).toContain('API_KEY=[REDACTED]')
    expect(result.error).not.toContain('abcdefghijklmnop')
  })

  it('leaves VALUE-SHAPE detection to the consumer, as this package documents', async () => {
    // redactSecrets is name-keyed by design (see redactSecretsInCode); a
    // credential in a URL authority is caught by the consumer's redactor, which
    // is why GuardOptions.redactError exists and why molecule-dev passes one.
    const guarded = guardToolExecute(exec, async () => {
      throw new Error('connect failed: postgres://postgres:postgres@localhost/app')
    })
    const bare = (await guarded({ command: 'x' })) as { error: string }
    expect(bare.error).toContain('postgres:postgres@')

    const layered = guardToolExecute(
      exec,
      async () => {
        throw new Error('connect failed: postgres://postgres:postgres@localhost/app')
      },
      { redactError: (m) => m.replace(/(:\/\/[^:@\s]+:)[^@\s]+@/g, '$1[REDACTED]@') },
    )
    const safe = (await layered({ command: 'x' })) as { error: string }
    expect(safe.error).not.toContain('postgres:postgres@')
  })

  it('uses a stronger redactor when the consumer supplies one', async () => {
    const guarded = guardToolExecute(
      exec,
      async () => {
        throw new Error('token FAKE-TOKEN-abcdefghijklmnop')
      },
      { redactError: (m) => m.replace(/FAKE-TOKEN-\S+/g, '[REDACTED]') },
    )
    const result = (await guarded({ command: 'x' })) as { error: string }
    expect(result.error).toContain('[REDACTED]')
    expect(result.error).not.toContain('abcdefghijklmnop')
  })
})

/**
 * The host-only launch purpose ({@link PLATFORM_PROOF}) must survive the execute boundary while
 * staying unreachable from model input: `normalizeToolInput` copies the input object, and a copy
 * keeps symbol-keyed properties, while JSON parsing — how every model tool call arrives — cannot
 * produce one.
 */
describe('normalizeToolInput — the host proof mark', () => {
  it('carries the symbol through normalization and into the handler', async () => {
    const { input } = normalizeToolInput(exec, { command: 'ls', [PLATFORM_PROOF]: true })
    expect(isPlatformProofLaunch(input)).toBe(true)
    const seen: unknown[] = []
    const guarded = guardToolExecute(exec, async (received) => {
      seen.push(received)
      return { ok: true }
    })
    await guarded({ command: 'ls', [PLATFORM_PROOF]: true })
    expect(isPlatformProofLaunch(seen[0])).toBe(true)
  })

  it('cannot be forged through JSON, and a JSON `platform_proof` key does not claim it', () => {
    const forged = JSON.parse('{"command":"ls","platform_proof":true}') as Record<string, unknown>
    expect(isPlatformProofLaunch(forged)).toBe(false)
    const { input } = normalizeToolInput(exec, forged)
    expect(isPlatformProofLaunch(input)).toBe(false)
    // The unknown key is kept verbatim (handlers ignore it) — so nothing may read it as the mark.
    expect(input.platform_proof).toBe(true)
  })
})

describe('every declared tool schema', () => {
  it('has a required list its handler can rely on after guarding', async () => {
    for (const [name, schema] of Object.entries(TOOL_SCHEMAS)) {
      const required = (schema as NormalizableSchema).parameters?.required ?? []
      if (required.length === 0) continue
      const guarded = guardToolExecute(schema as NormalizableSchema, async () => {
        throw new Error('handler must not run')
      })
      const result = (await guarded({})) as { error: string }
      expect(result.error, name).toContain(`${name} needs`)
    }
  })
})

describe('normalizeEditReplacement and edit_file alias normalization', () => {
  const editSchema = TOOL_SCHEMAS.edit_file as NormalizableSchema

  it('normalizes replacement, newString, oldString, and replaceAll aliases', () => {
    expect(
      normalizeEditReplacement({
        oldString: 'before',
        replacement: 'after',
        replaceAll: true,
      }),
    ).toEqual({
      ok: true,
      old_string: 'before',
      new_string: 'after',
      replace_all: true,
      extraKeys: [],
    })

    expect(normalizeEditReplacement({ old_string: 'drop', replacement: '' })).toEqual({
      ok: true,
      old_string: 'drop',
      new_string: '',
      extraKeys: [],
    })

    expect(normalizeEditReplacement({ old_string: 'drop', newString: '' })).toEqual({
      ok: true,
      old_string: 'drop',
      new_string: '',
      extraKeys: [],
    })
  })

  it('accepts identical alias values cleanly', () => {
    expect(
      normalizeEditReplacement({
        old_string: 'x',
        oldString: 'x',
        new_string: 'y',
        newString: 'y',
        replacement: 'y',
        replace_all: true,
        replaceAll: true,
      }),
    ).toEqual({
      ok: true,
      old_string: 'x',
      new_string: 'y',
      replace_all: true,
      extraKeys: [],
    })
  })

  it('fails closed on conflicting aliases with zero em-dashes', () => {
    const cases: Array<[Record<string, unknown>, string[]]> = [
      [{ old_string: 'a', new_string: 'b', replacement: 'c' }, ['new_string', 'replacement']],
      [{ old_string: 'a', newString: 'b', replacement: 'c' }, ['newString', 'replacement']],
      [{ old_string: 'a', new_string: 'b', replacement: '' }, ['new_string', 'replacement']],
      [{ old_string: 'a', oldString: 'x', new_string: 'b' }, ['old_string', 'oldString']],
      [
        { old_string: 'a', new_string: 'b', replace_all: true, replaceAll: false },
        ['replace_all', 'replaceAll'],
      ],
    ]
    for (const [raw, expectedKeys] of cases) {
      const result = normalizeEditReplacement(raw)
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.conflictingKeys).toEqual(expectedKeys)
        for (const key of expectedKeys) {
          expect(result.error).toContain(`"${key}"`)
        }
        expect(result.error).not.toContain('\u2014')
      }
    }
  })

  it('normalizes top-level replacement in normalizeToolInput and skips aliasing on conflicting aliases', () => {
    const okNorm = normalizeToolInput(editSchema, {
      path: 'a.ts',
      old_string: 'old',
      replacement: '',
    })
    expect(okNorm.input.new_string).toBe('')
    expect(okNorm.aliased).toContain('replacement→new_string')
    expect(normalizeEditReplacement(okNorm.input)).toMatchObject({
      ok: true,
      old_string: 'old',
      new_string: '',
    })

    const conflictNorm = normalizeToolInput(editSchema, {
      path: 'a.ts',
      old_string: 'old',
      newString: 'first',
      replacement: 'second',
    })
    expect(conflictNorm.input.new_string).toBeUndefined()
    const checked = normalizeEditReplacement(conflictNorm.input)
    expect(checked.ok).toBe(false)
    if (!checked.ok) {
      expect(checked.conflictingKeys).toEqual(['newString', 'replacement'])
      expect(checked.error).not.toContain('\u2014')
    }
  })

  it('detects all top-level edit replacement aliases and expected_revision conflicts', () => {
    expect(hasEditReplacementField({ replacement: '' })).toBe(true)
    expect(hasEditReplacementField({ newString: 'x' })).toBe(true)
    expect(hasEditReplacementField({ oldString: 'x' })).toBe(true)
    expect(hasEditReplacementField({ path: 'a.ts' })).toBe(false)

    expect(normalizeExpectedRevision({ expected_revision: 'r1', expectedRevision: 'r1' })).toEqual({
      ok: true,
      value: 'r1',
    })
    const revConflict = normalizeExpectedRevision({
      expected_revision: 'r1',
      expectedRevision: 'r2',
    })
    expect(revConflict.ok).toBe(false)
    if (!revConflict.ok) {
      expect(revConflict.error).toContain('"expected_revision"')
      expect(revConflict.error).toContain('"expectedRevision"')
      expect(revConflict.error).not.toContain('\u2014')
    }
  })

  it('mirrors unambiguous nested aliases on edit_file replacements[] and expectedRevision without mutating caller input', () => {
    const editFilesSchema = MULTI_FILE_TOOL_SCHEMAS.edit_files as NormalizableSchema
    const rawEditFile = {
      path: 'src/a.ts',
      expectedRevision: 'rev-1',
      replacements: [
        { old_string: 'old1', replacement: 'new1' },
        { oldString: 'old2', newString: '', replaceAll: true },
      ],
    }
    const norm = normalizeToolInput(editSchema, rawEditFile)
    expect(norm.input.expected_revision).toBe('rev-1')
    const reps = norm.input.replacements as Array<Record<string, unknown>>
    expect(reps[0]?.new_string).toBe('new1')
    expect(reps[1]?.old_string).toBe('old2')
    expect(reps[1]?.new_string).toBe('')
    expect(reps[1]?.replace_all).toBe(true)
    expect(norm.aliased).toEqual(
      expect.arrayContaining([
        'expectedRevision→expected_revision',
        'replacements[0].replacement→replacements[0].new_string',
        'replacements[1].oldString→replacements[1].old_string',
        'replacements[1].newString→replacements[1].new_string',
        'replacements[1].replaceAll→replacements[1].replace_all',
      ]),
    )
    // Caller objects remain unmutated.
    expect((rawEditFile.replacements[0] as Record<string, unknown>).new_string).toBeUndefined()
    expect((rawEditFile as Record<string, unknown>).expected_revision).toBeUndefined()

    // Downstream normalizers accept synthesized canonical keys even after double normalization.
    const doubleNorm = normalizeToolInput(editSchema, norm.input)
    const doubleReps = doubleNorm.input.replacements as Array<Record<string, unknown>>
    expect(normalizeExpectedRevision(doubleNorm.input)).toEqual({ ok: true, value: 'rev-1' })
    expect(normalizeEditReplacement(doubleReps[0]!)).toMatchObject({
      ok: true,
      old_string: 'old1',
      new_string: 'new1',
    })
    expect(normalizeEditReplacement(doubleReps[1]!)).toMatchObject({
      ok: true,
      old_string: 'old2',
      new_string: '',
      replace_all: true,
    })

    // Multi-file edit_files mirrors files[].expectedRevision and files[].replacements[].
    const rawEditFiles = {
      files: [
        {
          path: 'src/a.ts',
          expectedRevision: 'rev-a',
          replacements: [{ oldString: 'a', replacement: 'b', replaceAll: false }],
        },
      ],
    }
    const batchNorm = normalizeToolInput(editFilesSchema, rawEditFiles)
    const files = batchNorm.input.files as Array<Record<string, unknown>>
    const fileReps = files[0]?.replacements as Array<Record<string, unknown>>
    expect(files[0]?.expected_revision).toBe('rev-a')
    expect(fileReps[0]?.old_string).toBe('a')
    expect(fileReps[0]?.new_string).toBe('b')
    expect(fileReps[0]?.replace_all).toBe(false)
    expect(normalizeExpectedRevision(files[0]!)).toEqual({ ok: true, value: 'rev-a' })
    expect(normalizeEditReplacement(fileReps[0]!)).toMatchObject({
      ok: true,
      old_string: 'a',
      new_string: 'b',
      replace_all: false,
    })
    expect((rawEditFiles.files[0] as Record<string, unknown>).expected_revision).toBeUndefined()
    expect(
      (rawEditFiles.files[0]!.replacements[0] as Record<string, unknown>).new_string,
    ).toBeUndefined()
  })

  it('leaves conflicting nested aliases unsynthesized in normalizeToolInput so edit_file and edit_files fail closed', () => {
    const editFilesSchema = MULTI_FILE_TOOL_SCHEMAS.edit_files as NormalizableSchema

    const editFileConflict = normalizeToolInput(editSchema, {
      path: 'src/a.ts',
      expected_revision: 'r1',
      expectedRevision: 'r2',
      replacements: [
        { old_string: 'a', new_string: 'b', replacement: 'c' },
        { old_string: 'a', newString: 'b', replacement: 'c' },
        { old_string: 'a', oldString: 'x', new_string: 'b' },
        { old_string: 'a', new_string: 'b', replace_all: true, replaceAll: false },
      ],
    })
    expect(normalizeExpectedRevision(editFileConflict.input).ok).toBe(false)
    const reps = editFileConflict.input.replacements as Array<Record<string, unknown>>
    expect(reps[1]).toBeDefined()
    expect(reps[1]!.new_string).toBeUndefined()
    for (const rep of reps) {
      const checked = normalizeEditReplacement(rep)
      expect(checked.ok).toBe(false)
      if (!checked.ok) expect(checked.error).not.toContain('\u2014')
    }

    const editFilesConflict = normalizeToolInput(editFilesSchema, {
      files: [
        {
          path: 'src/a.ts',
          expected_revision: 'r1',
          expectedRevision: 'r2',
          replacements: [{ oldString: 'a', newString: 'x', replacement: 'y' }],
        },
      ],
    })
    const files = editFilesConflict.input.files as Array<Record<string, unknown>>
    const fileReps = files[0]?.replacements as Array<Record<string, unknown>>
    expect(normalizeExpectedRevision(files[0]!).ok).toBe(false)
    expect(fileReps[0]).toBeDefined()
    expect(fileReps[0]!.old_string).toBe('a')
    expect(fileReps[0]!.new_string).toBeUndefined()
    const checkedNested = normalizeEditReplacement(fileReps[0]!)
    expect(checkedNested.ok).toBe(false)
    if (!checkedNested.ok) {
      expect(checkedNested.conflictingKeys).toEqual(['newString', 'replacement'])
      expect(checkedNested.error).not.toContain('\u2014')
    }
  })
})
