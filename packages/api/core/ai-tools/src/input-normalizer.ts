/**
 * Tool-input normalization: accept the parameter names a weak executor
 * actually sends, and never let a missing one reach a handler as `undefined`.
 *
 * @module
 */

import { redactSecrets } from './utilities.js'

/**
 * A tool call the handler refuses with a message meant for the model as is —
 * thrown from deep inside a handler (a path check), returned by the guard as the
 * call's `error` without the generic "check your parameters" wrapping.
 */
export class ToolInputError extends Error {}

/** The JSON-Schema-ish shape every tool in this package declares. */
export interface NormalizableSchema {
  name: string
  parameters?: {
    type?: string
    properties?: Record<string, { type?: string; description?: string }>
    required?: string[]
  }
}

/** The result of normalizing one tool call's input. */
export interface NormalizedInput {
  /** The input to hand the handler, with aliases moved onto the declared names. */
  input: Record<string, unknown>
  /** Declared-required parameters still absent after aliasing. */
  missing: string[]
  /** `alias→declared` pairs that were moved, for logging. */
  aliased: string[]
}

/**
 * Other names a model sends for a declared parameter, most likely first.
 *
 * Every entry here is a name a real run actually produced or a direct synonym
 * of one. `cmd` is the one that cost the most: `exec_command` read only
 * `input.command`, so a call sent as `{ cmd, timeout }` reached
 * `checkBlockedCommand(undefined)` and died with `Cannot read properties of
 * undefined (reading 'match')` — an internal TypeError, not a usable error. The
 * executor read that as "the shell tool is failing consistently now", stopped
 * verifying, and ended the turn reporting "All checks pass" while seven
 * acceptance checks failed (X0 rehearsal 83).
 */
const PARAM_ALIASES: Readonly<Record<string, readonly string[]>> = {
  command: ['cmd', 'shell', 'script', 'bash', 'commandLine', 'command_line', 'run'],
  path: ['file', 'filePath', 'file_path', 'filename', 'file_name', 'filepath', 'target'],
  content: [
    'contents',
    'body',
    'text',
    'data',
    'source',
    'markdown',
    'fileContent',
    'file_content',
  ],
  pattern: ['query', 'regex', 'search', 'searchPattern', 'search_pattern', 'text'],
  old_path: ['from', 'src', 'source', 'sourcePath', 'source_path', 'oldPath', 'old'],
  new_path: ['to', 'dest', 'destination', 'destinationPath', 'destination_path', 'newPath', 'new'],
  new_string: ['replacement'],
  name: ['skill', 'skillName', 'skill_name', 'title', 'planName', 'plan_name'],
  cwd: ['dir', 'directory', 'workdir', 'workingDirectory', 'working_directory'],
  include: ['glob', 'filePattern', 'file_pattern'],
}

/** `old_path` ⇄ `oldPath`, so a casing slip is never a missing parameter. */
function caseVariants(key: string): string[] {
  const camel = key.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase())
  const snake = key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
  return [camel, snake].filter((v) => v !== key)
}

/** Present means the key is there with a value that is not null/undefined. */
function present(obj: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(obj, key) && obj[key] !== undefined && obj[key] !== null
}

const warned = new Set<string>()

/** Canonical edit replacement keys whose aliases require fail-closed conflict checking. */
const EDIT_REPLACEMENT_CANONICAL_KEYS = new Set(['old_string', 'new_string', 'replace_all'])

/** Tracks canonical keys synthesized by {@link normalizeToolInput} so conflict detection inspects only caller-supplied keys. */
const synthesizedByInput = new WeakMap<Record<string, unknown>, Set<string>>()

/** Canonical field names and aliases accepted on an edit replacement object. */
export const EDIT_REPLACEMENT_KEY_GROUPS: ReadonlyArray<{
  readonly canonical: 'old_string' | 'new_string' | 'replace_all'
  readonly keys: readonly string[]
}> = [
  { canonical: 'old_string', keys: ['old_string', 'oldString'] },
  { canonical: 'new_string', keys: ['new_string', 'newString', 'replacement'] },
  { canonical: 'replace_all', keys: ['replace_all', 'replaceAll'] },
]

/** All canonical and alias property names accepted on an edit replacement entry. */
export const EDIT_REPLACEMENT_ALL_KEYS: ReadonlySet<string> = new Set(
  EDIT_REPLACEMENT_KEY_GROUPS.flatMap((group) => group.keys),
)

/** Result of normalizing an edit replacement object or top-level edit fields. */
export type NormalizedEditReplacementResult =
  | {
      ok: true
      old_string?: unknown
      new_string?: unknown
      replace_all?: unknown
      /** Keys on the input that are not edit replacement keys or aliases. */
      extraKeys: string[]
    }
  | {
      ok: false
      error: string
      conflictingKeys: string[]
      canonical: 'old_string' | 'new_string' | 'replace_all'
    }

/** Options for {@link normalizeEditReplacement}. */
export interface NormalizeEditReplacementOptions {
  /** Optional location label for error messages (for example `edit_files.files[0].replacements[1]`). */
  label?: string
}

/** Format a list of quoted property names for error messages. */
function formatKeyList(keys: readonly string[]): string {
  if (keys.length <= 1) return keys.map((k) => `"${k}"`).join('')
  if (keys.length === 2) return `"${keys[0]}" and "${keys[1]}"`
  return `${keys
    .slice(0, -1)
    .map((k) => `"${k}"`)
    .join(', ')}, and "${keys[keys.length - 1]}"`
}

/**
 * Return true when `obj` carries any top-level edit text field or alias
 * (`old_string`, `oldString`, `new_string`, `newString`, `replacement`).
 *
 * @param obj - Tool input object to inspect.
 * @returns Whether any edit text field or alias is defined on `obj`.
 */
export function hasEditReplacementField(obj: Record<string, unknown>): boolean {
  return (
    obj.old_string !== undefined ||
    obj.oldString !== undefined ||
    obj.new_string !== undefined ||
    obj.newString !== undefined ||
    obj.replacement !== undefined
  )
}

/**
 * Normalize an edit replacement object (or top-level `edit_file` arguments),
 * resolving `oldString` to `old_string`, `newString` and `replacement` to `new_string`,
 * and `replaceAll` to `replace_all`.
 *
 * Fails closed when two or more aliases for the same field are supplied with
 * different values (`!==`). Identical values (`===`) are accepted cleanly, and
 * empty strings (`""`) are preserved for deletions.
 *
 * @param raw - Plain object carrying edit replacement fields.
 * @param options - Optional label prefix for error messages.
 * @returns Normalized fields or a fail-closed conflict error.
 */
export function normalizeEditReplacement(
  raw: Record<string, unknown>,
  options?: NormalizeEditReplacementOptions,
): NormalizedEditReplacementResult {
  const synthesized = synthesizedByInput.get(raw)
  const resolved: { old_string?: unknown; new_string?: unknown; replace_all?: unknown } = {}

  for (const group of EDIT_REPLACEMENT_KEY_GROUPS) {
    const supplied: Array<{ key: string; value: unknown }> = []
    for (const key of group.keys) {
      if (key === group.canonical && synthesized?.has(key)) continue
      if (Object.hasOwn(raw, key) && raw[key] !== undefined) {
        supplied.push({ key, value: raw[key] })
      }
    }
    if (supplied.length === 0) continue
    const first = supplied[0]!
    if (supplied.some((entry) => entry.value !== first.value)) {
      const conflictingKeys = supplied.map((entry) => entry.key)
      const prefix = options?.label ? `${options.label}: ` : ''
      return {
        ok: false,
        canonical: group.canonical,
        conflictingKeys,
        error:
          `Nothing changed: ${prefix}conflicting edit arguments (` +
          `${formatKeyList(conflictingKeys)} have different values). ` +
          `Pass only "${group.canonical}".`,
      }
    }
    resolved[group.canonical] = first.value
  }

  const extraKeys = Object.keys(raw).filter(
    (key) => !EDIT_REPLACEMENT_ALL_KEYS.has(key) && !(synthesized?.has(key) ?? false),
  )

  return {
    ok: true,
    ...(resolved.old_string !== undefined ? { old_string: resolved.old_string } : {}),
    ...(resolved.new_string !== undefined ? { new_string: resolved.new_string } : {}),
    ...(resolved.replace_all !== undefined ? { replace_all: resolved.replace_all } : {}),
    extraKeys,
  }
}

/**
 * Normalize `expected_revision` and `expectedRevision`, failing closed when
 * both are supplied with different values (`!==`).
 *
 * @param raw - Plain object carrying revision fields.
 * @param label - Optional location label for error messages.
 * @returns Normalized revision value or a fail-closed conflict error.
 */
export function normalizeExpectedRevision(
  raw: Record<string, unknown>,
  label?: string,
): { ok: true; value?: unknown } | { ok: false; error: string } {
  const synthesized = synthesizedByInput.get(raw)
  const hasSnake =
    !synthesized?.has('expected_revision') &&
    Object.hasOwn(raw, 'expected_revision') &&
    raw.expected_revision !== undefined
  const hasCamel = Object.hasOwn(raw, 'expectedRevision') && raw.expectedRevision !== undefined
  if (hasSnake && hasCamel && raw.expected_revision !== raw.expectedRevision) {
    const prefix = label ? `${label}: ` : ''
    return {
      ok: false,
      error:
        `Nothing changed: ${prefix}conflicting edit arguments (` +
        '"expected_revision" and "expectedRevision" have different values). ' +
        'Pass only "expected_revision".',
    }
  }
  return {
    ok: true,
    ...(hasSnake
      ? { value: raw.expected_revision }
      : hasCamel
        ? { value: raw.expectedRevision }
        : {}),
  }
}

/**
 * Mirrors unambiguous `expectedRevision` onto `expected_revision` on `target`,
 * recording the synthesized key while leaving conflicting values unsynthesized
 * so {@link normalizeExpectedRevision} still fails closed.
 *
 * @param target - Cloned input or file-entry object to enrich in place.
 * @param synthesized - Set tracking keys synthesized onto `target`.
 * @param labelPrefix - Optional path prefix for `aliased` log entries.
 * @param aliased - Output list of `alias→canonical` mappings applied.
 */
function mirrorExpectedRevisionAlias(
  target: Record<string, unknown>,
  synthesized: Set<string>,
  labelPrefix: string,
  aliased: string[],
): void {
  if (Object.hasOwn(target, 'expected_revision') && target.expected_revision !== undefined) return
  if (
    !Object.hasOwn(target, 'expectedRevision') ||
    target.expectedRevision === undefined ||
    target.expectedRevision === null
  ) {
    return
  }
  target.expected_revision = target.expectedRevision
  synthesized.add('expected_revision')
  aliased.push(`${labelPrefix}expectedRevision→${labelPrefix}expected_revision`)
}

/**
 * Returns a shallow clone of a nested edit replacement object with unambiguous
 * caller-supplied aliases (`oldString`, `newString`/`replacement`, `replaceAll`)
 * mirrored onto their canonical keys (`old_string`, `new_string`, `replace_all`).
 * Conflicting alias pairs are left unsynthesized so downstream edit handlers
 * still fail closed with zero disk writes.
 *
 * @param rawItem - Element from `replacements[]`.
 * @param labelPrefix - Path prefix for `aliased` log entries.
 * @param aliased - Output list of `alias→canonical` mappings applied.
 * @returns Cloned and normalized replacement entry, or `rawItem` if not an object.
 */
function normalizeNestedEditReplacement(
  rawItem: unknown,
  labelPrefix: string,
  aliased: string[],
): unknown {
  if (typeof rawItem !== 'object' || rawItem === null || Array.isArray(rawItem)) {
    return rawItem
  }
  const source = rawItem as Record<string, unknown>
  const item: Record<string, unknown> = { ...source }
  const itemSynthesized = new Set<string>(synthesizedByInput.get(source))

  for (const group of EDIT_REPLACEMENT_KEY_GROUPS) {
    const canonical = group.canonical
    if (Object.hasOwn(item, canonical) && item[canonical] !== undefined) continue
    const matched = group.keys.filter(
      (alias) => alias !== canonical && Object.hasOwn(item, alias) && item[alias] !== undefined,
    )
    if (matched.length === 0) continue
    const firstVal = item[matched[0]!]
    if (matched.some((alias) => item[alias] !== firstVal)) continue
    if (firstVal === null) continue
    item[canonical] = firstVal
    itemSynthesized.add(canonical)
    aliased.push(`${labelPrefix}${matched[0]!}→${labelPrefix}${canonical}`)
  }

  if (itemSynthesized.size > 0) synthesizedByInput.set(item, itemSynthesized)
  return item
}

/** Options shared by {@link guardToolExecute} and {@link guardAITool}. */
export interface GuardOptions {
  /**
   * Redactor applied to a THROWN error's message before it is returned to the
   * model. Defaults to this package's `redactSecrets`.
   */
  redactError?: (message: string) => string
}

/**
 * Move known aliases onto the declared parameter names and report what is still
 * missing. Unknown keys are left in place — handlers ignore them, and dropping
 * them would hide a model's intent from anything reading the call log.
 *
 * @param schema - The tool's declared schema.
 * @param raw - Whatever the model sent as the tool input.
 * @returns The normalized input plus the missing-required and aliased lists.
 */
export function normalizeToolInput(schema: NormalizableSchema, raw: unknown): NormalizedInput {
  const rawIsObj = typeof raw === 'object' && raw !== null && !Array.isArray(raw)
  const input: Record<string, unknown> = rawIsObj ? { ...(raw as Record<string, unknown>) } : {}

  const properties = schema.parameters?.properties ?? {}
  const declared = Object.keys(properties)
  const declaredSet = new Set(declared)
  const aliased: string[] = []
  const synthesized = new Set<string>(
    rawIsObj ? synthesizedByInput.get(raw as Record<string, unknown>) : undefined,
  )

  for (const key of declared) {
    const candidates = [...caseVariants(key), ...(PARAM_ALIASES[key] ?? [])]
    if (EDIT_REPLACEMENT_CANONICAL_KEYS.has(key)) {
      if (Object.hasOwn(input, key) && input[key] !== undefined) continue
      const matched = candidates.filter(
        (alias) =>
          !declaredSet.has(alias) && Object.hasOwn(input, alias) && input[alias] !== undefined,
      )
      if (matched.length === 0) continue
      const firstVal = input[matched[0]!]
      if (matched.some((alias) => input[alias] !== firstVal)) continue
      if (firstVal === null) continue
      const alias = matched[0]!
      input[key] = firstVal
      synthesized.add(key)
      aliased.push(`${alias}→${key}`)
      continue
    }
    if (present(input, key)) continue
    for (const alias of candidates) {
      // Never steal a name this same schema declares: `path` on rename_file
      // would be ambiguous between old_path and new_path, so it stays unread.
      if (declaredSet.has(alias)) continue
      if (!present(input, alias)) continue
      input[key] = input[alias]
      synthesized.add(key)
      aliased.push(`${alias}→${key}`)
      break
    }
  }

  // Mirror unambiguous nested aliases on edit_file (replacements[] and expectedRevision)
  // and edit_files (files[].expectedRevision and files[].replacements[]) so outer holds
  // and pre-tool hooks inspect canonical fields while conflicting aliases still fail closed.
  if (schema.name === 'edit_file') {
    mirrorExpectedRevisionAlias(input, synthesized, '', aliased)
    if (Array.isArray(input.replacements)) {
      input.replacements = input.replacements.map((item, idx) =>
        normalizeNestedEditReplacement(item, `replacements[${idx}].`, aliased),
      )
    }
  } else if (schema.name === 'edit_files' && Array.isArray(input.files)) {
    input.files = input.files.map((rawEntry, fileIdx) => {
      if (typeof rawEntry !== 'object' || rawEntry === null || Array.isArray(rawEntry)) {
        return rawEntry
      }
      const sourceEntry = rawEntry as Record<string, unknown>
      const entry: Record<string, unknown> = { ...sourceEntry }
      const entrySynthesized = new Set<string>(synthesizedByInput.get(sourceEntry))
      mirrorExpectedRevisionAlias(entry, entrySynthesized, `files[${fileIdx}].`, aliased)
      if (Array.isArray(entry.replacements)) {
        entry.replacements = entry.replacements.map((item, repIdx) =>
          normalizeNestedEditReplacement(
            item,
            `files[${fileIdx}].replacements[${repIdx}].`,
            aliased,
          ),
        )
      }
      if (entrySynthesized.size > 0) synthesizedByInput.set(entry, entrySynthesized)
      return entry
    })
  }

  if (synthesized.size > 0) synthesizedByInput.set(input, synthesized)

  // A declared string that arrived as a number/boolean is stringified rather
  // than handed to a handler that will call .match()/.split() on it.
  for (const key of declared) {
    if (properties[key]?.type !== 'string') continue
    if (EDIT_REPLACEMENT_CANONICAL_KEYS.has(key)) continue
    const value = input[key]
    if (typeof value === 'number' || typeof value === 'boolean') input[key] = String(value)
  }

  const required = schema.parameters?.required ?? []
  const missing = required.filter((key) => {
    if (!present(input, key)) return true
    const value = input[key]
    return typeof value === 'string' && value.trim() === '' && key !== 'content'
  })

  if (aliased.length > 0) {
    const signature = `${schema.name}:${aliased.join(',')}`
    if (!warned.has(signature)) {
      warned.add(signature)
      console.warn(`[ai-tools] ${schema.name} input normalized (${aliased.join(', ')})`)
    }
  }

  return { input, missing, aliased }
}

/**
 * The error a tool returns when a required parameter is still absent after
 * aliasing. Model-facing, so it names the right parameter, what was actually
 * sent, and the shape of a correct call — everything needed to fix it in one
 * turn instead of concluding the tool is broken.
 *
 * @param schema - The tool's declared schema.
 * @param input - The normalized input (used to list the keys that were sent).
 * @param missing - The required parameters still absent.
 * @returns A single-sentence-per-clause error string.
 */
export function missingParamError(
  schema: NormalizableSchema,
  input: Record<string, unknown>,
  missing: string[],
): string {
  const properties = schema.parameters?.properties ?? {}
  const sent = Object.keys(input)
  const names = missing.map((k) => `"${k}"`).join(', ')
  const example = Object.fromEntries(
    (schema.parameters?.required ?? []).map((k) => [k, `<${properties[k]?.type ?? 'value'}>`]),
  )
  return (
    `${schema.name} needs ${missing.length === 1 ? 'the parameter' : 'the parameters'} ${names}. ` +
    (sent.length > 0 ? `You sent: ${sent.join(', ')}. ` : 'You sent no parameters. ') +
    `Call it as ${JSON.stringify(example)}. This is a parameter-name problem, not a broken tool — ` +
    'retry the same call with the names above.'
  )
}

/**
 * Wrap a tool handler so every call is normalized first and a handler that
 * THROWS returns something the model can act on.
 *
 * The guard deliberately does NOT pre-empt the handler when a required
 * parameter looks absent: several handlers accept a documented older shape
 * (`edit_file`'s top-level `old_string`/`new_string`) or answer a missing
 * parameter with far better guidance than a generic message could (`edit_file`
 * telling the model to re-read the file). It steps in only where the handler
 * would otherwise crash — and when it does, a still-missing required parameter
 * is the accurate diagnosis for that crash, so it is reported as one.
 *
 * @param schema - The tool's declared schema.
 * @param impl - The raw handler.
 * @returns A handler with the same signature, guarded.
 */
export function guardToolExecute(
  schema: NormalizableSchema,
  impl: (input: Record<string, unknown>, ...rest: never[]) => Promise<unknown>,
  options: GuardOptions = {},
): (input: unknown, ...rest: never[]) => Promise<unknown> {
  // A thrown message is untrusted text (a connection string in a driver error,
  // a key echoed by a failing command). The guard turns a throw into a RETURNED
  // result, which leaves the consumer's thrown-error redaction path unused — so
  // the message is redacted here, before it can reach the model, the SSE stream
  // or the stored transcript. Defaults to this package's name-keyword redactor;
  // pass a stronger one where the consumer has it.
  const redactError = options.redactError ?? redactSecrets
  return async (raw: unknown, ...rest: never[]) => {
    const { input, missing } = normalizeToolInput(schema, raw)
    try {
      return await impl(input, ...rest)
    } catch (e: unknown) {
      if (e instanceof ToolInputError) return { error: e.message }
      if (missing.length > 0) return { error: missingParamError(schema, input, missing) }
      const message = redactError(e instanceof Error ? e.message : String(e))
      return {
        error:
          `${schema.name} failed: ${message}. Parameters sent: ${Object.keys(input).join(', ') || '(none)'}. ` +
          `This tool expects ${JSON.stringify(schema.parameters?.required ?? [])} — check them and retry.`,
      }
    }
  }
}

/**
 * Apply {@link guardToolExecute} to a ready-made tool object (the
 * `@molecule/api-ai` `AITool` shape: `{ name, description, parameters,
 * execute }`), returning a copy whose `execute` is guarded.
 *
 * Use it at the point a consumer hands its full tool list to the model, so
 * tools built outside this package get the same treatment as the ones built
 * inside it.
 *
 * @param tool - The tool to guard.
 * @returns A copy with a guarded `execute`.
 */
export function guardAITool<
  T extends {
    name: string
    parameters?: unknown
    execute: (input: unknown, ...rest: never[]) => Promise<unknown>
  },
>(tool: T, options: GuardOptions = {}): T {
  const schema: NormalizableSchema = {
    name: tool.name,
    parameters: tool.parameters as NormalizableSchema['parameters'],
  }
  return {
    ...tool,
    execute: guardToolExecute(
      schema,
      tool.execute as (input: Record<string, unknown>, ...rest: never[]) => Promise<unknown>,
      options,
    ),
  }
}
