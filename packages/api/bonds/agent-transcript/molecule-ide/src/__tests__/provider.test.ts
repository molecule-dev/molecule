import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'

import ts from 'typescript'
import { describe, expect, it } from 'vitest'

import * as agentTranscript from '@molecule/api-agent-transcript'

import * as moleculeIdeModule from '../index.js'
import { provider } from '../provider.js'

// A stored molecule.dev conversation (a benchmark build, trimmed): a visible prompt, platform
// messages, a system card, assistant turns with write_file / edit_file calls.
const text = readFileSync(join(__dirname, 'fixtures', 'conversation.json'), 'utf8')
const stored = JSON.parse(text) as {
  messages: Array<{ role: string; hidden?: boolean; content: string }>
}

describe('detect', () => {
  it('recognizes a stored conversation and the bare messages array', () => {
    expect(provider.detect({ text })).toBe(true)
    expect(provider.detect({ text: JSON.stringify(stored.messages) })).toBe(true)
  })

  it('refuses a generic chat log, other formats and non-JSON', () => {
    expect(
      provider.detect({
        text: JSON.stringify({
          messages: [
            { role: 'user', content: 'hi' },
            { role: 'assistant', content: 'hello' },
          ],
        }),
      }),
    ).toBe(false)
    expect(provider.detect({ text: '{"type":"session_meta","payload":{}}' })).toBe(false)
    expect(provider.detect({ text: '# Codex conversation' })).toBe(false)
    expect(() => provider.read({ text: '[]' })).toThrow(/Not a Molecule IDE conversation/)
  })
})

describe('read', () => {
  const s = provider.read({ text })
  const users = stored.messages.filter((m) => m.role === 'user' && !m.hidden)

  it('keeps only what people typed as user turns', () => {
    expect(s).toMatchObject({ format: 'molecule-ide', harness: 'Molecule IDE' })
    const prompts = s.turns.filter((t) => t.role === 'user').map((t) => t.text)
    expect(prompts).toEqual(users.map((u) => u.content.trim()))
    expect(prompts.some((p) => /^\[(project-context|auto-continue)\]/.test(p))).toBe(false)
  })

  it('folds consecutive assistant messages into one turn, with the model and the files written', () => {
    expect(s.turns.map((t) => t.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
    const build = s.turns[1]
    expect(build.model).toBe('deepseek-flash')
    expect(build.text).toContain('Writing the new content now.')
    expect(build.files.length).toBeGreaterThanOrEqual(5)
    expect(build.files.every((f) => f.path.startsWith('/workspace/'))).toBe(true)
    expect(build.files.some((f) => f.kind === 'edit' && f.text.length > 0)).toBe(true)
  })

  it('keeps an elided write as incomplete, never as empty-but-complete', () => {
    const elided = s.turns.flatMap((t) => t.files).filter((f) => !f.complete)
    expect(elided.length).toBeGreaterThan(0)
    expect(elided.every((f) => f.text === '' && f.kind === 'create')).toBe(true)
  })

  it('treats [auto-continue] / [project-context] as platform messages even when not marked hidden', () => {
    const extra = {
      messages: [...stored.messages, { role: 'user', content: '[auto-continue] Keep going.' }],
    }
    const s2 = provider.read({ text: JSON.stringify(extra) })
    expect(s2.turns.filter((t) => t.role === 'user')).toHaveLength(users.length)
  })

  it('preserves separate assistant turns when consecutive JSON messages use different models', () => {
    const multi = {
      projectId: 'proj-1',
      messages: [
        { role: 'user', content: 'Draft an opening.' },
        { role: 'assistant', model: 'gpt-6.2-sol', content: 'First draft.' },
        { role: 'assistant', model: 'deepseek-flash', content: 'Second pass.' },
      ],
    }
    const parsed = provider.read({ text: JSON.stringify(multi) })
    expect(parsed.model).toBeUndefined()
    expect(
      parsed.turns.filter((t) => t.role === 'assistant').map((t) => [t.model, t.text]),
    ).toEqual([
      ['gpt-6.2-sol', 'First draft.'],
      ['deepseek-flash', 'Second pass.'],
    ])
  })
})

describe('markdown export', () => {
  const md = [
    '# Molecule IDE conversation',
    '',
    'Model: gpt-5.4-mini',
    'Started: 2026-12-20T10:00:00Z',
    '',
    '## User',
    '',
    'Write an opening for the section on reading the finished article.',
    '',
    '---',
    '',
    '## Assistant',
    '',
    'Let the article read like an article first.',
    '',
    '```markdown',
    '## User',
    'fenced heading stays inside the assistant reply',
    '```',
    '',
    '## Activity',
    '',
    '    Add: posts/intro.md',
    '    Let the article read like an article first.',
    '',
    '## Assistant (deepseek-flash)',
    '',
    'Trimmed the second sentence for clarity.',
    '',
    '```diff',
    '+++ b/posts/intro.md',
    '+Trimmed the second sentence for clarity.',
    '```',
  ].join('\n')

  it('detects Molecule IDE Markdown exports and refuses other Markdown documents', () => {
    expect(provider.detect({ text: md, fileName: 'molecule.md' })).toBe(true)
    expect(
      provider.detect({
        text: '# Molecule IDE Transcript\n\n**Model:** gpt-6.2-sol\n\n## User\nHi\n\n## Assistant\nHello',
      }),
    ).toBe(true)
    expect(provider.detect({ text: '# Molecule IDE conversation\n\nNo turns here.' })).toBe(false)
    expect(
      provider.detect({ text: '# Codex conversation\n\n## User\nHi\n\n## Assistant\nHello' }),
    ).toBe(false)
  })

  it('extracts roles, header and per-turn models, fenced headings, and file writes', () => {
    const session = provider.read({ text: md, fileName: 'molecule.md' })
    expect(session.format).toBe('molecule-ide')
    expect(session.harness).toBe('Molecule IDE')
    expect(session.startedAt).toBe('2026-12-20T10:00:00Z')
    expect(session.model).toBeUndefined()
    expect(session.turns).toHaveLength(3)
    expect(session.turns[0]).toMatchObject({
      role: 'user',
      text: 'Write an opening for the section on reading the finished article.',
    })
    expect(session.turns[1]).toMatchObject({
      role: 'assistant',
      model: 'gpt-5.4-mini',
    })
    expect(session.turns[1].text).toContain('fenced heading stays inside the assistant reply')
    expect(session.turns[1].files).toEqual([
      {
        path: 'posts/intro.md',
        kind: 'create',
        text: 'Let the article read like an article first.',
        complete: true,
      },
    ])
    expect(session.turns[2]).toMatchObject({
      role: 'assistant',
      model: 'deepseek-flash',
    })
    expect(session.turns[2].files).toEqual([
      {
        path: 'posts/intro.md',
        kind: 'edit',
        text: 'Trimmed the second sentence for clarity.',
        complete: false,
      },
    ])
  })

  it('sets session.model when a Markdown export uses a single model', () => {
    const single =
      '# Molecule IDE conversation\n\nModel: gpt-5.4-mini\n\n## User\nHi\n\n---\n\n## Assistant\nHello'
    const session = provider.read({ text: single })
    expect(session.format).toBe('molecule-ide')
    expect(session.model).toBe('gpt-5.4-mini')
    expect(session.turns.map((t) => [t.role, t.text, t.model])).toEqual([
      ['user', 'Hi', undefined],
      ['assistant', 'Hello', 'gpt-5.4-mini'],
    ])
  })

  it('strips trailing unindented --- separators after Activity while preserving indented rules inside files', () => {
    const text = [
      '# Molecule IDE conversation',
      'Model: gpt-6.2-sol',
      '',
      '## User',
      'Create notes.md.',
      '',
      '## Assistant',
      'Created notes.md.',
      '',
      '## Activity',
      '    Add: notes.md',
      '    # Notes',
      '    ---',
      '',
      '---',
      '',
      '## Assistant (gpt-6.3-astra)',
      'Done.',
    ].join('\n')
    const session = provider.read({ text, fileName: 'conversation.md' })
    expect(session.turns[1]?.files).toEqual([
      { path: 'notes.md', kind: 'create', text: '# Notes\n---', complete: true },
    ])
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
          "'@molecule/api-agent-transcript-molecule-ide'",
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
          if (spec === '@molecule/api-agent-transcript-molecule-ide') return moleculeIdeModule
          throw new Error(`Unexpected import: ${spec}`)
        }
        runInNewContext(outputText, { require: req, module: mod, exports: mod.exports })
        const session = mod.exports.session!
        expect(session.format).toBe('molecule-ide')
        if (i === 0) {
          expect(examples[0]!.length).toBeLessThanOrEqual(650)
          expect(session.model).toBe('gpt-6.2-sol')
          expect(session.turns[1]?.files[0]).toEqual({
            path: 'notes.md',
            kind: 'create',
            text: '# Notes\n',
            complete: true,
          })
        } else {
          expect(session.turns[1]).toEqual({
            role: 'assistant',
            model: 'gpt-6.2-sol',
            text: 'Created notes.md.',
            files: [{ path: 'notes.md', kind: 'create', text: '# Notes', complete: true }],
          })
        }
      }
    },
  )
})
