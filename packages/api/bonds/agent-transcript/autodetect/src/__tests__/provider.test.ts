import * as nodeFs from 'node:fs'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import * as nodePath from 'node:path'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'

import ts from 'typescript'
import { describe, expect, it } from 'vitest'

import type { AgentTranscriptReader } from '@molecule/api-agent-transcript'
import * as agentTranscript from '@molecule/api-agent-transcript'
import * as textProvenance from '@molecule/api-text-provenance'
import * as textProvenanceOverlap from '@molecule/api-text-provenance-overlap'

import * as autodetectModule from '../index.js'
import { createReader, harnessReaders, provider } from '../provider.js'

// The real fixtures each reader is tested against.
const bond = (name: string, file: string): string =>
  readFileSync(
    join(__dirname, '..', '..', '..', name, 'src', '__tests__', 'fixtures', file),
    'utf8',
  )

describe('the bundled reader', () => {
  it('reads each harness’s file with its own reader', () => {
    const cases: Array<[string, string, string]> = [
      ['claude-code', 'export-v2.1.281.txt', 'claude-code'],
      ['claude-code', 'session-v2.1.281.jsonl', 'claude-code'],
      ['codex', 'export-v0.156.1.md', 'codex'],
      ['codex', 'rollout-v0.156.1.jsonl', 'codex'],
      ['molecule-ide', 'conversation.json', 'molecule-ide'],
      ['molecule-ide', 'export.md', 'molecule-ide'],
      ['gemini-cli', 'session-2026-09-29T10-00-a1b2c3d4.jsonl', 'gemini-cli'],
      ['cline', 'cline-ui_messages.json', 'cline'],
      ['opencode', 'opencode-export.json', 'opencode'],
      ['pi', 'session-v1.0.0.jsonl', 'pi'],
      ['copilot-chat', 'chat.json', 'copilot-chat'],
      ['aider', '.aider.chat.history.md', 'aider'],
    ]
    for (const [dir, file, format] of cases) {
      const text = bond(dir, file)
      expect(provider.detect({ text, fileName: file })).toBe(true)
      const s = provider.read({ text, fileName: file })
      expect(s.format).toBe(format)
      expect(s.turns[0].role).toBe('user')
      expect(s.turns.some((t) => t.role === 'assistant' && t.files.length > 0)).toBe(true)
    }
  })

  it('reads a hand-written chat as a Markdown chat, never as a harness, and the harness list refuses it', () => {
    // A "Human:/Assistant:" imitation is not any harness's real export.
    const imitation = 'Claude Code · 2026-08-14\n\nHuman: write a post\n\nAssistant: Here it is.\n'
    expect(provider.read({ text: imitation }).format).toBe('markdown-chat')
    const harnessOnly = createReader(harnessReaders)
    expect(harnessOnly.detect({ text: imitation })).toBe(false)
    expect(() => harnessOnly.read({ text: imitation, fileName: 'fake.txt' })).toThrow(
      /No transcript reader recognizes fake\.txt\. Readers tried: Claude Code, Codex CLI, Molecule IDE, Gemini CLI, Cline \/ Roo Code, OpenCode, Pi, GitHub Copilot Chat, Cursor, Aider\./,
    )
  })

  it('throws on a file no reader recognizes, naming it', () => {
    expect(() => provider.read({ text: 'just some notes', fileName: 'notes.txt' })).toThrow(
      /No transcript reader recognizes notes\.txt\. Readers tried: .*Markdown chat\./,
    )
  })

  it('claims every fixture of every reader bond with exactly its own reader', () => {
    const dirs: Array<[string, string]> = [
      ['claude-code', 'claude-code'],
      ['codex', 'codex'],
      ['molecule-ide', 'molecule-ide'],
      ['gemini-cli', 'gemini-cli'],
      ['cline', 'cline'],
      ['opencode', 'opencode'],
      ['pi', 'pi'],
      ['copilot-chat', 'copilot-chat'],
      ['cursor', 'cursor'],
      ['aider', 'aider'],
      ['markdown-chat', 'markdown-chat'],
    ]
    const all = [...harnessReaders]
    let checked = 0
    for (const [dir, format] of dirs) {
      const fixtures = join(__dirname, '..', '..', '..', dir, 'src', '__tests__', 'fixtures')
      for (const file of readdirSync(fixtures)) {
        const text = readFileSync(join(fixtures, file), 'utf8')
        const input = { text, fileName: file }
        expect(provider.read(input).format, `${dir}/${file}`).toBe(format)
        // No OTHER harness reader accepts it, whatever the order.
        const claimants = all.filter((r) => r.detect(input)).map((r) => r.format)
        expect(claimants, `${dir}/${file}`).toEqual(format === 'markdown-chat' ? [] : [format])
        checked++
      }
    }
    expect(checked).toBeGreaterThanOrEqual(20)
  })
})

describe('createReader', () => {
  it('delegates to the first reader that detects the input', () => {
    const mk = (format: string, match: string): AgentTranscriptReader => ({
      format,
      label: format,
      detect: (i) => i.text.includes(match),
      read: () => ({ format, harness: format, turns: [] }),
    })
    const r = createReader([mk('a', 'x'), mk('b', 'x'), mk('c', 'y')])
    expect(r.read({ text: 'x' }).format).toBe('a')
    expect(r.read({ text: 'y' }).format).toBe('c')
    expect(r.detect({ text: 'z' })).toBe(false)
  })
})

describe('documented JSDoc examples', () => {
  // TypeScript full program creation loads stdlib + @types/node and can exceed 2.5s on shared CI runners.
  it(
    'compiles and executes every @example block in src/index.ts with real declarations',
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
      expect(examples).toHaveLength(4)
      expect(examples[0]!.length).toBeLessThan(750)
      expect(src).not.toContain('\u2014')
      expect(readFileSync(join(__dirname, '..', 'files.ts'), 'utf8')).not.toContain('\u2014')
      expect(readFileSync(join(__dirname, '..', 'provider.ts'), 'utf8')).not.toContain('\u2014')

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
          "'@molecule/api-agent-transcript-autodetect'",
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
      }

      const req = (spec: string): unknown => {
        if (spec === 'node:fs') return nodeFs
        if (spec === 'node:path') return nodePath
        if (spec === '@molecule/api-agent-transcript') return agentTranscript
        if (spec === '@molecule/api-agent-transcript-autodetect') return autodetectModule
        if (spec === '@molecule/api-text-provenance') return textProvenance
        if (spec === '@molecule/api-text-provenance-overlap') return textProvenanceOverlap
        throw new Error(`Unexpected import: ${spec}`)
      }

      // Execute Example 0: concise declared-file loader Quick Start with mixed bare & prefixed paths.
      const quickDir = mkdtempSync(join(tmpdir(), 'mol-autodetect-qs-'))
      try {
        const postDir = join(quickDir, 'my-post')
        nodeFs.mkdirSync(postDir, { recursive: true })
        writeFileSync(
          join(postDir, 'session-1.md'),
          ['Model: claude-haiku-4-5', '', '## User', 'Hi', '', '## Assistant', 'Ok.'].join('\n'),
        )
        writeFileSync(
          join(postDir, 'session-2.md'),
          ['Model: gpt-5.2', '', '## User', 'Follow up', '', '## Assistant', 'Done.'].join('\n'),
        )
        const qsLogs: unknown[][] = []
        const { outputText: outQs } = ts.transpileModule(
          examples[0]!
            .replace("'./transcripts/my-post'", JSON.stringify(postDir))
            .replace("'./transcripts'", JSON.stringify(quickDir)),
          { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
        )
        const modQs: { exports: Record<string, unknown> } = { exports: {} }
        runInNewContext(outQs, {
          require: req,
          module: modQs,
          exports: modQs.exports,
          console: { log: (...args: unknown[]) => qsLogs.push(args) },
        })
        expect(qsLogs[0]).toEqual([
          ['session-1.md: claude-haiku-4-5', 'my-post/session-2.md: gpt-5.2'],
        ])
      } finally {
        rmSync(quickDir, { recursive: true, force: true })
      }

      // Execute Example 1: typed provenance & declared transcript publication composition.
      const { outputText: out0 } = ts.transpileModule(examples[1]!, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      })
      const mod0: {
        exports: {
          buildDocumentProvenance?: (input: {
            units: readonly string[]
            transcriptDir: string
            declaredFiles: readonly string[]
            summaries?: readonly textProvenance.AuxiliaryProvenanceInput[]
          }) => {
            projection: textProvenance.DocumentAttributionProjection
            authorshipModels: readonly string[]
            publishedTranscripts: readonly autodetectModule.PublishedTranscriptArtifact[]
          }
        }
      } = { exports: {} }
      runInNewContext(out0, { require: req, module: mod0, exports: mod0.exports })
      expect(typeof mod0.exports.buildDocumentProvenance).toBe('function')

      const dir = mkdtempSync(join(tmpdir(), 'mol-autodetect-doc-'))
      try {
        const humanParagraph = 'I kept a short notebook beside my keyboard while investigating.'
        const claudeParagraph =
          'Reading logs before source code reveals the exact execution path and state transitions leading up to a failure.'
        const codexParagraph =
          'Atomic staged directory swaps ensure failed builds never overwrite an already published static site.'
        writeFileSync(
          join(dir, 'claude.txt'),
          [
            'Claude Code v2.1.281',
            'Model: claude-haiku-4-5',
            '',
            '❯ Explain why engineers should read logs before source code.',
            '',
            `● ${claudeParagraph}`,
          ].join('\n'),
        )
        writeFileSync(
          join(dir, 'codex.md'),
          [
            'Model: gpt-5.2',
            '',
            '## User',
            'Explain atomic staged directory swaps.',
            '',
            '## Assistant (gpt-5.2)',
            codexParagraph,
          ].join('\n'),
        )
        // Undeclared file on disk must never be read or published.
        writeFileSync(
          join(dir, 'undeclared-private.md'),
          'Model: private\n\n## User\nSecret\n\n## Assistant\nPrivate\n',
        )

        const baseOut = mod0.exports.buildDocumentProvenance!({
          units: [humanParagraph, claudeParagraph, codexParagraph],
          transcriptDir: dir,
          declaredFiles: ['claude.txt', 'codex.md'],
        })
        const withSummaryOut = mod0.exports.buildDocumentProvenance!({
          units: [humanParagraph, claudeParagraph, codexParagraph],
          transcriptDir: dir,
          declaredFiles: ['claude.txt', 'codex.md'],
          summaries: [
            {
              id: 'sec-0',
              kind: 'summary',
              text: 'Logs and atomic staging protect static deployments.',
              model: 'deepseek-chat',
              unitIndex: 0,
            },
          ],
        })

        expect(baseOut.publishedTranscripts.map((t) => t.outputName)).toEqual([
          'claude.txt',
          'codex.md',
        ])
        expect(baseOut.authorshipModels).toEqual(['claude-haiku-4-5', 'gpt-5.2'])
        expect(baseOut.projection.units[0]?.origin).toBe('human')
        expect(baseOut.projection.units[1]).toMatchObject({
          origin: 'ai',
          model: 'claude-haiku-4-5',
        })
        expect(baseOut.projection.units[2]).toMatchObject({
          origin: 'ai',
          model: 'gpt-5.2',
        })
        // Authorship totals and authorship models stay unchanged after adding auxiliary summaries.
        expect(withSummaryOut.projection.words).toBe(baseOut.projection.words)
        expect(withSummaryOut.projection.aiWords).toBe(baseOut.projection.aiWords)
        expect(withSummaryOut.projection.aiShare).toBe(baseOut.projection.aiShare)
        expect(withSummaryOut.authorshipModels).toEqual(['claude-haiku-4-5', 'gpt-5.2'])
        expect(withSummaryOut.projection.auxiliary).toHaveLength(1)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }

      // Execute Example 2: multi-harness autodetect + createReader(harnessReaders).
      const logs: unknown[][] = []
      const { outputText: out1 } = ts.transpileModule(
        `${examples[2]!}\nmodule.exports = { claude, codex, ide, harnessOnly }\n`,
        { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
      )
      const mod1: {
        exports: {
          claude?: agentTranscript.AgentSession
          codex?: agentTranscript.AgentSession
          ide?: agentTranscript.AgentSession
          harnessOnly?: AgentTranscriptReader
        }
      } = { exports: {} }
      runInNewContext(out1, {
        require: req,
        module: mod1,
        exports: mod1.exports,
        console: { log: (...args: unknown[]) => logs.push(args) },
      })
      expect(mod1.exports.claude?.format).toBe('claude-code')
      expect(mod1.exports.claude?.model).toBe('claude-haiku-4-5')
      expect(mod1.exports.codex?.format).toBe('codex')
      expect(mod1.exports.ide?.format).toBe('molecule-ide')
      expect(mod1.exports.harnessOnly?.format).toBe('autodetect')
      expect(mod1.exports.harnessOnly?.label).toContain('Claude Code')
      expect(logs[0]).toEqual([
        'claude-code',
        'codex',
        'molecule-ide',
        'autodetect',
        mod1.exports.harnessOnly?.label,
      ])
    },
  )
})
