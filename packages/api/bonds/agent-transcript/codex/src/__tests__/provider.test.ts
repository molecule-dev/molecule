import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'

import ts from 'typescript'
import { describe, expect, it } from 'vitest'

import * as agentTranscript from '@molecule/api-agent-transcript'

import * as codexModule from '../index.js'
import { findPatches, writesOfPatch } from '../patch.js'
import { provider } from '../provider.js'

const fixture = (name: string): string => readFileSync(join(__dirname, 'fixtures', name), 'utf8')
// Real files from one Codex CLI 0.156.1 session: its Markdown export and its rollout.
const md = fixture('export-v0.156.1.md')
const rollout = fixture('rollout-v0.156.1.jsonl')

const PROMPT =
  'Reply with a markdown heading "## Why logs first" and two short paragraphs, one with **bold** words, then a two-item bullet list. Then create a file notes.md containing "# Notes" and two sentences, then change "Notes" to "Field notes" in it.'
const NOTES =
  '# Notes\n\nLogs show what happened before an issue appeared.\nReview them first to guide the investigation.'

describe('detect', () => {
  it('recognizes the Markdown export and the rollout', () => {
    expect(provider.detect({ text: md })).toBe(true)
    expect(provider.detect({ text: rollout })).toBe(true)
  })

  it('refuses other formats', () => {
    expect(provider.detect({ text: '# My notes\n\n## User\n\nhi' })).toBe(false)
    expect(
      provider.detect({
        text: '{"type":"user","uuid":"a","message":{"role":"user","content":"hi"}}',
      }),
    ).toBe(false)
    expect(() => provider.read({ text: 'hello', fileName: 'x.md' })).toThrow(
      /Not a Codex CLI transcript \(x\.md\)/,
    )
  })
})

describe('the Markdown export', () => {
  const s = provider.read({ text: md })

  it('reads one user turn as typed and one assistant turn, keeping the reply’s own ## heading', () => {
    expect(s).toMatchObject({ format: 'codex', harness: 'Codex CLI' })
    expect(s.model).toBeUndefined()
    expect(s.turns.map((t) => t.role)).toEqual(['user', 'assistant'])
    expect(s.turns[0].text).toBe(PROMPT)
    expect(s.turns[1].text).toContain('## Why logs first\n\n**Logs provide evidence**')
    expect(s.turns[1].text).toMatch(/- Review errors and timestamps\.\n- Use the findings/)
  })

  it('reads the Activity file changes: the added file whole, the update’s added lines', () => {
    expect(s.turns[1].files).toEqual([
      { path: '/home/user/logs-demo/notes.md', kind: 'create', text: NOTES, complete: true },
      {
        path: '/home/user/logs-demo/notes.md',
        kind: 'edit',
        text: '# Field notes',
        complete: true,
      },
    ])
  })

  it('extracts optional Model header metadata and per-turn Assistant (model) tags', () => {
    const withModel = [
      '# Codex conversation',
      '',
      'Model: gpt-6.2-sol',
      '',
      '## User',
      '',
      'Draft the intro.',
      '',
      '## Assistant',
      '',
      'First paragraph.',
      '',
      '## Assistant (gpt-6.3-astra)',
      '',
      'Refined paragraph.',
    ].join('\n')
    expect(provider.detect({ text: withModel })).toBe(true)
    const parsed = provider.read({ text: withModel })
    expect(parsed.model).toBe('gpt-6.2-sol')
    expect(parsed.turns).toHaveLength(3)
    expect(parsed.turns[1].model).toBe('gpt-6.2-sol')
    expect(parsed.turns[2].model).toBe('gpt-6.3-astra')

    // Preserve ordinary headings like `## User (account owner)` inside prose and never promote
    // a single tagged turn's model to session metadata when another assistant turn is untagged.
    const mixedAttribution = [
      '# Codex conversation',
      '',
      '## User',
      '',
      'Explain roles.',
      '',
      '## Assistant (gpt-6.2-sol)',
      '',
      '## User (account owner)',
      '',
      'Account owners manage billing.',
      '',
      '## Assistant',
      '',
      'Untagged follow-up.',
    ].join('\n')
    const mixed = provider.read({ text: mixedAttribution })
    expect(mixed.model).toBeUndefined()
    expect(mixed.turns).toHaveLength(3)
    expect(mixed.turns[1].text).toContain('## User (account owner)')
    expect(mixed.turns[1].model).toBe('gpt-6.2-sol')
    expect(mixed.turns[2].model).toBeUndefined()
  })

  it('preserves user-authored Markdown horizontal rules and subheadings across turns', () => {
    const withRules = [
      '# Codex conversation',
      '',
      'Model: gpt-6.2-sol',
      '',
      '## User',
      '',
      'Keep this divider:',
      '',
      '---',
      '',
      '## Section detail',
      '',
      'Second paragraph after rule.',
      '',
      '## Assistant',
      '',
      'First reply block.',
      '',
      '---',
      '',
      'Second reply block.',
    ].join('\n')
    const parsed = provider.read({ text: withRules })
    expect(parsed.turns).toHaveLength(2)
    expect(parsed.turns[0].text).toContain('---\n\n## Section detail')
    expect(parsed.turns[1].text).toContain('First reply block.\n\n---\n\nSecond reply block.')
  })

  it('reads raw *** Begin Patch blocks inside ## Activity (indented, unindented, fenced, and quoted) without double-counting', () => {
    const quotedPatch = '*** Begin Patch\n*** Add File: quoted.md\n+From JSON call\n*** End Patch'
    const text = [
      '# Codex conversation',
      '',
      '## User',
      '',
      'Write the files.',
      '',
      '## Assistant',
      '',
      'Done.',
      '',
      '## Activity',
      '',
      '    *** Begin Patch',
      '    *** Add File: indented.md',
      '    +# Indented',
      '    +Line two',
      '    *** Update File: edited.ts',
      '    @@',
      '    -oldValue',
      '    +newValue',
      '    *** Delete File: removed.txt',
      '    *** End Patch',
      '',
      '## Activity',
      '',
      '*** Begin Patch',
      '*** Add File: unindented.md',
      '+Plain block',
      '*** End Patch',
      '',
      '## Activity',
      '',
      '```patch',
      '*** Begin Patch',
      '*** Update File: fenced.ts',
      '@@',
      '-before',
      '+after',
      '*** End Patch',
      '```',
      '',
      '## Activity',
      '',
      `    apply_patch(${JSON.stringify({ input: quotedPatch })})`,
    ].join('\n')

    const parsed = provider.read({ text })
    expect(parsed.turns).toHaveLength(2)
    expect(parsed.turns[1].files).toEqual([
      { path: 'indented.md', kind: 'create', text: '# Indented\nLine two', complete: true },
      { path: 'edited.ts', kind: 'edit', text: 'newValue', complete: true },
      { path: 'unindented.md', kind: 'create', text: 'Plain block', complete: true },
      { path: 'fenced.ts', kind: 'edit', text: 'after', complete: true },
      { path: 'quoted.md', kind: 'create', text: 'From JSON call', complete: true },
    ])
  })

  it('reads mixed rendered Add:/Update: and raw *** Begin Patch blocks inside one ## Activity', () => {
    const text = [
      '# Codex conversation',
      '',
      '## User',
      '',
      'Create a.md, edit b.md, and update c.md.',
      '',
      '## Assistant',
      '',
      'Updated all three.',
      '',
      '## Activity',
      '',
      '    file changes: Completed · 1 changes',
      '    Add: a.md',
      '    # File A',
      '',
      '    *** Begin Patch',
      '    *** Update File: b.md',
      '    @@',
      '    -old b',
      '    +new b',
      '    *** End Patch',
      '',
      '    file changes: Completed · 1 changes',
      '    Update { move_path: None }: c.md',
      '    @@ -1 +1 @@',
      '    -old c',
      '    +new c',
    ].join('\n')

    const parsed = provider.read({ text })
    expect(parsed.turns[1].files).toEqual([
      { path: 'a.md', kind: 'create', text: '# File A', complete: true },
      { path: 'b.md', kind: 'edit', text: 'new b', complete: true },
      { path: 'c.md', kind: 'edit', text: 'new c', complete: true },
    ])
  })

  it('never attributes example *** Begin Patch blocks pasted inside ## User to assistant files', () => {
    const text = [
      '# Codex conversation',
      '',
      '## User',
      '',
      'Here is an example patch format I want you to explain:',
      '',
      '*** Begin Patch',
      '*** Add File: user-example.md',
      '+Do not attribute this to the assistant.',
      '*** End Patch',
      '',
      '    *** Begin Patch',
      '    *** Update File: indented-user-example.ts',
      '    @@',
      '    -a',
      '    +b',
      '    *** End Patch',
      '',
      '## Assistant',
      '',
      'That format wraps file additions and hunks between Begin Patch and End Patch.',
    ].join('\n')

    const parsed = provider.read({ text })
    expect(parsed.turns).toHaveLength(2)
    expect(parsed.turns[0].role).toBe('user')
    expect(parsed.turns[0].files).toEqual([])
    expect(parsed.turns[0].text).toContain('*** Add File: user-example.md')
    expect(parsed.turns[1].role).toBe('assistant')
    expect(parsed.turns[1].files).toEqual([])
  })

  it('strips trailing --- turn separators cleanly while preserving indented rules inside Activity files', () => {
    const text = [
      '# Codex conversation',
      '',
      '## User',
      '',
      '',
      'First prompt.',
      '',
      '---',
      '',
      '## Assistant',
      '',
      'First reply.',
      '',
      '----',
      '',
      '## Activity',
      '',
      '    file changes: Completed · 1 changes',
      '    Add: rules.md',
      '    # Section',
      '    ---',
      '',
      '---',
      '',
      '## User',
      '',
      'Follow-up prompt.',
      '',
      '---',
      '',
      '## Assistant',
      '',
      'Follow-up reply.',
      '',
      '---',
      '',
    ].join('\n')

    const parsed = provider.read({ text })
    expect(parsed.turns.map((t) => ({ role: t.role, text: t.text }))).toEqual([
      { role: 'user', text: 'First prompt.' },
      { role: 'assistant', text: 'First reply.' },
      { role: 'user', text: 'Follow-up prompt.' },
      { role: 'assistant', text: 'Follow-up reply.' },
    ])
    expect(parsed.turns[1].files).toEqual([
      { path: 'rules.md', kind: 'create', text: '# Section\n---', complete: true },
    ])
  })

  it('matches the worked Activity and model-tag example in src/index.ts', () => {
    const indexSrc = readFileSync(join(__dirname, '..', 'index.ts'), 'utf8')
    expect(indexSrc).not.toContain('—')

    const text = [
      '# Codex conversation',
      'Model: gpt-6.2-sol',
      '',
      '## User',
      'Create notes.md and refine its heading.',
      '',
      '## Assistant',
      'Created notes.md.',
      '',
      '## Activity',
      '    file changes: Completed · 1 changes',
      '    Add: notes.md',
      '    # Notes',
      '',
      '---',
      '',
      '## Assistant (gpt-6.3-astra)',
      'Updated the heading.',
      '',
      '## Activity',
      '    *** Begin Patch',
      '    *** Update File: notes.md',
      '    @@',
      '    -# Notes',
      '    +# Field notes',
      '    *** End Patch',
    ].join('\n')

    const parsed = provider.read({ text, fileName: 'codex-session.md' })
    expect(parsed.model).toBe('gpt-6.2-sol')
    expect(parsed.turns).toHaveLength(3)
    expect(parsed.turns[1]).toEqual({
      role: 'assistant',
      model: 'gpt-6.2-sol',
      text: 'Created notes.md.',
      files: [{ path: 'notes.md', kind: 'create', text: '# Notes', complete: true }],
    })
    expect(parsed.turns[2]).toEqual({
      role: 'assistant',
      model: 'gpt-6.3-astra',
      text: 'Updated the heading.',
      files: [{ path: 'notes.md', kind: 'edit', text: '# Field notes', complete: true }],
    })
  })
})

describe('the rollout', () => {
  const s = provider.read({ text: rollout, fileName: 'rollout.jsonl' })

  it('reads version, model, start time and the same conversation as the export', () => {
    expect(s).toMatchObject({
      harnessVersion: '0.156.1',
      model: 'gpt-6-astra',
      startedAt: '2026-09-24T05:48:54.289Z',
    })
    expect(s.turns.map((t) => t.role)).toEqual(['user', 'assistant'])
    expect(s.turns[0].text).toBe(PROMPT)
    expect(s.turns[1].model).toBe('gpt-6-astra')
    expect(s.turns[1].text).toBe(provider.read({ text: md }).turns[1].text)
  })

  it('drops the injected environment context and developer messages', () => {
    expect(s.turns.some((t) => /environment_context|permissions instructions/.test(t.text))).toBe(
      false,
    )
  })

  it('reads the patches the code-mode call passed to tools.apply_patch', () => {
    expect(s.turns[1].files).toEqual([
      { path: 'notes.md', kind: 'create', text: NOTES, complete: true },
      { path: 'notes.md', kind: 'edit', text: '# Field notes', complete: true },
    ])
  })
})

describe('apply_patch', () => {
  const patch =
    '*** Begin Patch\n*** Add File: a.md\n+one\n+two\n*** Update File: b.ts\n@@\n-old\n+new\n context\n*** Delete File: c.txt\n*** End Patch'

  it('finds a patch raw, in JSON arguments, and in a quoted string', () => {
    expect(findPatches(patch)).toEqual([patch])
    expect(findPatches(JSON.stringify({ input: patch }))).toEqual([patch])
    expect(findPatches(`text(await tools.apply_patch(${JSON.stringify(patch)}))`)).toEqual([patch])
  })

  it('reads added files whole and updates as their added lines', () => {
    expect(writesOfPatch(patch)).toEqual([
      { path: 'a.md', kind: 'create', text: 'one\ntwo', complete: true },
      { path: 'b.ts', kind: 'edit', text: 'new', complete: true },
    ])
  })

  it('does not truncate multiline patches when an added line contains *** End Patch text', () => {
    const trickyPatch = [
      '*** Begin Patch',
      '*** Add File: docs.md',
      '+Intro line',
      '+*** End Patch inline',
      '+*** End Patch',
      '+Trailing line after literal marker',
      '*** Add File: second.md',
      '+Second file body',
      '*** End Patch',
    ].join('\n')

    expect(findPatches(trickyPatch)).toEqual([trickyPatch])
    expect(writesOfPatch(trickyPatch)).toEqual([
      {
        path: 'docs.md',
        kind: 'create',
        text: 'Intro line\n*** End Patch inline\n*** End Patch\nTrailing line after literal marker',
        complete: true,
      },
      { path: 'second.md', kind: 'create', text: 'Second file body', complete: true },
    ])

    const mdExport = [
      '# Codex conversation',
      '',
      '## User',
      'Document patch delimiters.',
      '',
      '## Assistant',
      'Done.',
      '',
      '## Activity',
      ...trickyPatch.split('\n').map((line) => `    ${line}`),
    ].join('\n')
    const parsed = provider.read({ text: mdExport })
    expect(parsed.turns[1].files).toEqual([
      {
        path: 'docs.md',
        kind: 'create',
        text: 'Intro line\n*** End Patch inline\n*** End Patch\nTrailing line after literal marker',
        complete: true,
      },
      { path: 'second.md', kind: 'create', text: 'Second file body', complete: true },
    ])
  })
})

describe('documented JSDoc examples', () => {
  it('compiles all @example blocks in src/index.ts and executes inline examples with exact documented output', () => {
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
    expect(examples).toHaveLength(3)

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
    for (let i = 0; i < examples.length; i++) {
      const virtualPath = join(__dirname, '..', `__doc_example_${i}.ts`)
      const rewritten = examples[i]!.replaceAll(
        "'@molecule/api-agent-transcript-codex'",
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
      const program = ts.createProgram([virtualPath], options, host)
      const diags = ts
        .getPreEmitDiagnostics(program, program.getSourceFile(virtualPath))
        .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'))
      expect(diags, `example ${i} diagnostics`).toEqual([])

      if (i === 0) continue // Reads 'codex-session.md' from disk; typechecked above.
      const { outputText } = ts.transpileModule(`${examples[i]!}\nmodule.exports = { session }\n`, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      })
      const mod: { exports: { session?: agentTranscript.AgentSession } } = { exports: {} }
      const req = (spec: string): unknown => {
        if (spec === '@molecule/api-agent-transcript') return agentTranscript
        if (spec === '@molecule/api-agent-transcript-codex') return codexModule
        throw new Error(`Unexpected import: ${spec}`)
      }
      runInNewContext(outputText, { require: req, module: mod, exports: mod.exports })
      const session = mod.exports.session!
      expect(session.format).toBe('codex')
      expect(session.model).toBe('gpt-6.2-sol')
      if (i === 1) {
        expect(session.turns[1]).toEqual({
          role: 'assistant',
          model: 'gpt-6.2-sol',
          text: 'Created notes.md.',
          files: [{ path: 'notes.md', kind: 'create', text: '# Notes', complete: true }],
        })
        expect(session.turns[2]).toEqual({
          role: 'assistant',
          model: 'gpt-6.3-astra',
          text: 'Updated the heading.',
          files: [{ path: 'notes.md', kind: 'edit', text: '# Field notes', complete: true }],
        })
      } else {
        expect(session.turns[1]?.files[0]).toEqual({
          path: 'notes.md',
          kind: 'create',
          text: '# Notes',
          complete: true,
        })
      }
    }
  })
})
