import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'

import ts from 'typescript'
import { describe, expect, it } from 'vitest'

import * as agentTranscript from '@molecule/api-agent-transcript'

import * as claudeCodeModule from '../index.js'
import { provider } from '../provider.js'

const fixture = (name: string): string => readFileSync(join(__dirname, 'fixtures', name), 'utf8')
// Real files from one Claude Code 2.1.281 session: its `/export` and its session log.
const exportText = fixture('export-v2.1.281.txt')
const jsonl = fixture('session-v2.1.281.jsonl')

const FIRST_PROMPT =
  'Reply with a markdown heading "## Why logs first", then two short paragraphs about reading logs before code, one with bold words, then a bullet list of two items. Do not use any tools.'

describe('detect', () => {
  it('recognizes the /export text and the session log', () => {
    expect(provider.detect({ text: exportText })).toBe(true)
    expect(provider.detect({ text: jsonl })).toBe(true)
  })

  it('refuses other formats', () => {
    expect(provider.detect({ text: '# Codex conversation\n\n## User\n\nhi\n' })).toBe(false)
    expect(provider.detect({ text: '{"messages":[{"role":"user","content":"hi"}]}' })).toBe(false)
    expect(provider.detect({ text: 'Human: hi\n\nAssistant: hello\n' })).toBe(false)
    expect(() => provider.read({ text: 'plain notes', fileName: 'notes.txt' })).toThrow(
      /Not a Claude Code transcript \(notes\.txt\)/,
    )
  })
})

describe('the /export text', () => {
  const s = provider.read({ text: exportText })

  it('reads the header: version and the model display name', () => {
    expect(s).toMatchObject({
      format: 'claude-code',
      harness: 'Claude Code',
      harnessVersion: '2.1.281',
      model: 'Haiku 4.5',
    })
  })

  it('reads each prompt as one line of what was typed, not the terminal wrapping', () => {
    expect(s.turns.map((t) => t.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
    expect(s.turns[0].text).toBe(FIRST_PROMPT)
    expect(s.turns[2].text).toMatch(
      /^Now use the Write tool .* change "Notes" to "Field notes"\. Then say: written$/,
    )
  })

  it('re-joins wrapped paragraphs and keeps list items apart', () => {
    const reply = s.turns[1].text.split('\n\n')
    expect(reply[0]).toBe('Why logs first')
    expect(reply[1]).toMatch(
      /^When debugging, logs are your most direct window into what the code actually did\. .* logs tell you what did happen\.$/,
    )
    expect(reply[1]).not.toContain('\n')
    expect(reply[3].split('\n')).toHaveLength(2)
    expect(reply[3]).toMatch(
      /^- Log context is temporal — it captures the full sequence of events leading up to the failure/,
    )
  })

  it('reads what Write and Update put into the file, joining lines broken mid-word', () => {
    expect(s.turns[3].files).toEqual([
      {
        path: 'notes.md',
        kind: 'create',
        text: '# Notes\n\nThis is the first sentence of my notes. This is the second sentence of my notes.',
        complete: true,
      },
      { path: 'notes.md', kind: 'edit', text: '# Field notes', complete: true },
    ])
    expect(s.turns[3].text).toBe('written')
  })

  it('drops the collapsed activity line that follows a prompt', () => {
    const text = exportText.replace(
      '❯ Now use',
      '  Made 1 scratchpad edit +1 (ctrl+o to expand)\n\n❯ Now use',
    )
    expect(provider.read({ text }).turns[2].text).toMatch(/^Now use the Write tool/)
  })

  it('preserves multi-paragraph user prompts across blank lines while still dropping collapsed activity', () => {
    const text = [
      ' ▐▛███▛█   Claude Code v2.1.281',
      '▝▜██████▀  Haiku 4.5 · Claude Max',
      '',
      '❯ First paragraph of the prompt, wrapped',
      '  across two lines.',
      '',
      '  Second paragraph with extra instructions',
      '  that must not be truncated.',
      '',
      '  Made 1 edit (ctrl+o to expand)',
      '',
      '● Done.',
    ].join('\n')
    const parsed = provider.read({ text })
    expect(parsed.turns[0]).toMatchObject({
      role: 'user',
      text: 'First paragraph of the prompt, wrapped across two lines.\n\nSecond paragraph with extra instructions that must not be truncated.',
    })
  })

  it('extracts model from a plain Model: header before the first turn and agrees with assistant turns', () => {
    const text = [
      'Claude Code v2.1.281',
      'Model: sample-1',
      '',
      '❯ First prompt',
      '',
      '● First reply',
      '',
      '❯ Second prompt',
      '',
      '● Second reply',
    ].join('\n')
    const parsed = provider.read({ text })
    expect(parsed.model).toBe('sample-1')
    const assistantModels = parsed.turns.filter((t) => t.role === 'assistant').map((t) => t.model)
    expect(assistantModels).toEqual(['sample-1', 'sample-1'])
  })

  it('extracts model from a bold **Model:** header (case-insensitive, with box-drawing prefix)', () => {
    const text = [
      ' ▐▛███▛█   Claude Code v2.1.281',
      '│  **model:** sample-1',
      '',
      '❯ Hello',
      '',
      '● Hi there',
    ].join('\n')
    const parsed = provider.read({ text })
    expect(parsed.model).toBe('sample-1')
    expect(parsed.turns[1]?.model).toBe('sample-1')
  })

  it('gives explicit Model: header metadata precedence over a banner line', () => {
    const text = [
      ' ▐▛███▛█   Claude Code v2.1.281',
      '▝▜██████▀  Haiku 4.5 · Claude Max',
      'Model: explicit-model',
      '',
      '❯ Hello',
      '',
      '● Hi there',
    ].join('\n')
    const parsed = provider.read({ text })
    expect(parsed.model).toBe('explicit-model')
    expect(parsed.turns[1]?.model).toBe('explicit-model')
  })

  it('never matches Model: lines inside user or assistant conversation prose', () => {
    const withoutHeaderModel = [
      'Claude Code v2.1.281',
      '',
      '❯ Quote this header:',
      '  Model: fake-user',
      'Model: fake-user-unindented',
      '',
      '● Here is the example:',
      '  **Model:** fake-assistant',
      'Model: fake-assistant-unindented',
    ].join('\n')
    const parsedWithout = provider.read({ text: withoutHeaderModel })
    expect(parsedWithout.model).toBeUndefined()
    expect(parsedWithout.turns[1]).toBeDefined()
    expect(parsedWithout.turns[1]!.model).toBeUndefined()

    const withHeaderModel = [
      'Claude Code v2.1.281',
      'Model: real-header-model',
      '',
      '❯ Ignore this line:',
      'Model: fake-user',
      '',
      '● Response body:',
      'Model: fake-assistant',
    ].join('\n')
    const parsedWith = provider.read({ text: withHeaderModel })
    expect(parsedWith.model).toBe('real-header-model')
    expect(parsedWith.turns[1]).toBeDefined()
    expect(parsedWith.turns[1]!.model).toBe('real-header-model')

    // Also ignore Model: lines past the 12-line header cap.
    const pastCap = [
      'Claude Code v2.1.281',
      ...Array.from({ length: 12 }, (_, i) => `Preamble line ${i + 1}`),
      'Model: too-deep',
      '',
      '❯ Hello',
      '',
      '● Reply',
    ].join('\n')
    const parsedPastCap = provider.read({ text: pastCap })
    expect(parsedPastCap.model).toBeUndefined()
    expect(parsedPastCap.turns[1]).toBeDefined()
    expect(parsedPastCap.turns[1]!.model).toBeUndefined()
  })

  it('never mistakes Date · Time or arbitrary middle-dot preamble lines for a native model banner', () => {
    const dateTimePreamble = [
      'Claude Code v2.1.281',
      '2026-12-27 · 10:00',
      'Model: claude-test',
      '',
      '❯ Hello',
      '',
      '● Hi there',
    ].join('\n')
    const parsed = provider.read({ text: dateTimePreamble })
    expect(parsed.model).toBe('claude-test')
    expect(parsed.turns[1]?.model).toBe('claude-test')

    const keyValuePreamble = [
      'Claude Code v2.1.281',
      'Date: 2026-12-27 · 10:00',
      'Session notes · draft',
      'Model: claude-test',
      '',
      '❯ Hello',
      '',
      '● Hi there',
    ].join('\n')
    const parsedKv = provider.read({ text: keyValuePreamble })
    expect(parsedKv.model).toBe('claude-test')
    expect(parsedKv.turns[1]?.model).toBe('claude-test')

    const projectTeamPreamble = [
      'Claude Code v2.1.281',
      'Project Atlas · Team',
      'Model: claude-test',
      '',
      '❯ Hello',
      '',
      '● Hi there',
    ].join('\n')
    const parsedProjectTeam = provider.read({ text: projectTeamPreamble })
    expect(parsedProjectTeam.model).toBe('claude-test')
    expect(parsedProjectTeam.turns[1]?.model).toBe('claude-test')

    const projectClaudeTeamPreamble = [
      'Claude Code v2.1.281',
      'Project Atlas · Claude Team',
      'Model: claude-test',
      '',
      '❯ Hello',
      '',
      '● Hi there',
    ].join('\n')
    expect(provider.read({ text: projectClaudeTeamPreamble }).model).toBe('claude-test')

    // Generic prose/project titles containing "Opus" or "Claude" must never be misclassified
    // as a Claude model banner, with or without an explicit Model: header.
    for (const heading of [
      'Project Opus · Team',
      'Our Claude migration · Team',
      'Project Opus · Claude Max',
      'Our Claude migration · Claude Team',
    ]) {
      const withExplicit = [
        'Claude Code v2.1.281',
        heading,
        'Model: claude-test',
        '',
        '❯ Hello',
        '',
        '● Hi there',
      ].join('\n')
      expect(provider.read({ text: withExplicit }).model, `${heading} with Model:`).toBe(
        'claude-test',
      )

      const withoutExplicit = [
        'Claude Code v2.1.281',
        heading,
        '',
        '❯ Hello',
        '',
        '● Hi there',
      ].join('\n')
      expect(
        provider.read({ text: withoutExplicit }).model,
        `${heading} without Model:`,
      ).toBeUndefined()
    }

    // Real concrete Claude Code banners without an explicit Model: header still parse cleanly.
    for (const [banner, expected] of [
      ['Opus 4.6 · Claude Pro', 'Opus 4.6'],
      ['Sonnet 4.5 (1M context) · API Usage Billing', 'Sonnet 4.5 (1M context)'],
      ['claude-sonnet-4-5-20250929 · Amazon Bedrock', 'claude-sonnet-4-5-20250929'],
    ]) {
      const nativeExport = [
        ' ▐▛███▛█   Claude Code v2.1.281',
        `▝▜██████▀  ${banner}`,
        '',
        '❯ Hello',
        '',
        '● Hi there',
      ].join('\n')
      expect(provider.read({ text: nativeExport }).model, banner).toBe(expected)
    }

    const dateOnlyWithoutModel = [
      'Claude Code v2.1.281',
      '2026-12-27 · 10:00',
      '',
      '❯ Hello',
      '',
      '● Hi there',
    ].join('\n')
    expect(provider.read({ text: dateOnlyWithoutModel }).model).toBeUndefined()
  })

  it('strips paired box-drawing delimiters from both start and end of boxed headers', () => {
    const boxedModel = [
      '┌──────────────────────────┐',
      '│ Claude Code v2.1.281     │',
      '│ Model: claude-test       │',
      '└──────────────────────────┘',
      '',
      '❯ Hello',
      '',
      '● Hi there',
    ].join('\n')
    expect(provider.detect({ text: boxedModel })).toBe(true)
    const parsed = provider.read({ text: boxedModel })
    expect(parsed.harnessVersion).toBe('2.1.281')
    expect(parsed.model).toBe('claude-test')
    expect(parsed.turns[1]?.model).toBe('claude-test')

    const boxedBanner = [
      '┌────────────────────────────────┐',
      '│  Claude Code v2.1.281          │',
      '│  Sonnet 4.6 · Claude Pro       │',
      '└────────────────────────────────┘',
      '',
      '❯ Hello',
      '',
      '● Hi there',
    ].join('\n')
    expect(provider.read({ text: boxedBanner }).model).toBe('Sonnet 4.6')
  })
})

describe('documented JSDoc examples', () => {
  // TypeScript full program creation loads stdlib + @types/node and can exceed 2.5s on shared CI runners.
  it(
    'compiles and executes every @example block in src/index.ts with exact documented output',
    { timeout: 20_000 },
    () => {
      const indexPath = join(__dirname, '..', 'index.ts')
      const src = readFileSync(indexPath, 'utf8')
      const examples: string[] = []
      const re = /@example\s*\n\s*\*\s*```(?:typescript|ts)\n([\s\S]*?)```/g
      let match: RegExpExecArray | null
      while ((match = re.exec(src)) !== null) {
        examples.push(
          match[1]
            .split('\n')
            .map((line) => line.replace(/^\s*\*\s?/, ''))
            .join('\n')
            .trim(),
        )
      }
      expect(examples).toHaveLength(2)

      const options: ts.CompilerOptions = {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.NodeNext,
        moduleResolution: ts.ModuleResolutionKind.NodeNext,
        types: ['node'],
        strict: true,
        noEmit: true,
        skipLibCheck: true,
      }
      const baseHost = ts.createCompilerHost(options)
      let previousProgram: ts.Program | undefined
      for (let i = 0; i < examples.length; i++) {
        const virtualPath = join(__dirname, '..', `__doc_example_${i}.ts`)
        const rewritten = examples[i]!.replaceAll(
          "'@molecule/api-agent-transcript-claude-code'",
          "'./index.js'",
        )
        const host: ts.CompilerHost = {
          ...baseHost,
          fileExists: (f) => f === virtualPath || baseHost.fileExists(f),
          readFile: (f) => (f === virtualPath ? rewritten : baseHost.readFile(f)),
          getSourceFile: (f, lang) =>
            f === virtualPath
              ? ts.createSourceFile(f, rewritten, lang, true)
              : baseHost.getSourceFile(f, lang),
        }
        const program = ts.createProgram([virtualPath], options, host, previousProgram)
        previousProgram = program
        const diags = ts
          .getPreEmitDiagnostics(program, program.getSourceFile(virtualPath))
          .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'))
        expect(diags, `example ${i} diagnostics`).toEqual([])

        const { outputText } = ts.transpileModule(
          `${examples[i]!}\nmodule.exports = { session }\n`,
          {
            compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
          },
        )
        const mod: { exports: { session?: agentTranscript.AgentSession } } = { exports: {} }
        const req = (spec: string): unknown => {
          if (spec === '@molecule/api-agent-transcript') return agentTranscript
          if (spec === '@molecule/api-agent-transcript-claude-code') return claudeCodeModule
          throw new Error(`Unexpected import: ${spec}`)
        }
        runInNewContext(outputText, { require: req, module: mod, exports: mod.exports })
        const session = mod.exports.session!
        expect(session.format).toBe('claude-code')
        if (i === 0) {
          expect(examples[0]!.length).toBeLessThanOrEqual(650)
          expect(session.model).toBe('claude-haiku-4-5')
          expect(session.turns[0]).toEqual({
            role: 'user',
            text: 'Write notes.md.',
            files: [],
          })
          expect(session.turns[1]).toMatchObject({
            role: 'assistant',
            model: 'claude-haiku-4-5',
            text: 'Done.',
            files: [
              {
                path: 'notes.md',
                kind: 'create',
                text: '# Notes',
                complete: true,
              },
            ],
          })
        } else {
          expect(session.model).toBe('claude-haiku-4-5')
          expect(session.turns[1]?.files[0]).toEqual({
            path: 'notes.md',
            kind: 'create',
            text: '# Notes\n',
            complete: true,
          })
        }
      }
    },
  )
})

describe('the session log', () => {
  const s = provider.read({ text: jsonl, fileName: 'session.jsonl' })

  it('reads the version, the model and the start time', () => {
    expect(s).toMatchObject({ harnessVersion: '2.1.281', model: 'claude-haiku-4-5-20251001' })
    expect(s.startedAt).toMatch(/^2026-09-24T/)
  })

  it('has the same conversation as the export, with markdown as written', () => {
    expect(s.turns.map((t) => t.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
    expect(s.turns[0].text).toContain('## Why logs first')
    expect(s.turns[1].text.startsWith('## Why logs first')).toBe(true)
    expect(s.turns[1].text).toContain('**')
    expect(s.turns[1].model).toBe('claude-haiku-4-5-20251001')
  })

  it('drops the /export command and its output, and reads writes in full', () => {
    expect(
      s.turns.some((t) => /command-name|local-command|Conversation exported/.test(t.text)),
    ).toBe(false)
    const [write, edit] = s.turns[3].files
    expect(write).toMatchObject({
      kind: 'create',
      complete: true,
      text: expect.stringContaining('# Notes'),
    })
    expect(write.path.endsWith('/notes.md')).toBe(true)
    expect(edit).toMatchObject({ kind: 'edit', text: expect.stringContaining('Field notes') })
    expect(s.turns[3].text).toBe('written')
  })

  it('skips a torn last line and a subagent’s own messages', () => {
    const side = JSON.stringify({
      type: 'user',
      isSidechain: true,
      uuid: 'x',
      message: { role: 'user', content: 'subagent task' },
    })
    const s2 = provider.read({ text: `${jsonl}${side}\n{"type":"assistant","mess` })
    expect(s2.turns.map((t) => t.text)).not.toContain('subagent task')
    expect(s2.turns).toHaveLength(4)
  })
})
