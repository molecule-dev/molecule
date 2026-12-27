/**
 * The README example is real code: `readme-example.ts` is the module-level
 * `@example` of this package AND of `@molecule/api-text-provenance`,
 * `@molecule/api-agent-transcript` and `@molecule/api-agent-transcript-autodetect`
 * — byte for byte — and it runs here against a real Claude Code export.
 */
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { readTranscript, setProvider as setReader } from '@molecule/api-agent-transcript'
import { provider as autodetect } from '@molecule/api-agent-transcript-autodetect'
import { attributeText, setProvider as setAttribution } from '@molecule/api-text-provenance'

import { createProvider } from '../provider.js'
import { postProvenance, writeProvenance } from './readme-example.js'

/** All `@example` code fences of a file's module JSDoc, `*` gutters removed. */
function moduleExamples(file: string): string[] {
  const source = readFileSync(file, 'utf8')
  const doc = source.slice(source.indexOf('/**'), source.indexOf('*/'))
  const lines = doc.split('\n').map((line) => line.replace(/^\s*\* ?/, ''))
  const fences: string[] = []
  let cursor = 0
  while (cursor < lines.length) {
    const start = lines.findIndex((line, i) => i >= cursor && line.startsWith('@example'))
    if (start < 0) break
    const open = lines.findIndex((line, i) => i > start && line.startsWith('```'))
    const close = lines.findIndex((line, i) => i > open && line.startsWith('```'))
    if (open < 0 || close < 0) break
    fences.push(lines.slice(open + 1, close).join('\n'))
    cursor = close + 1
  }
  if (fences.length === 0) throw new Error(`no @example fence in ${file}`)
  return fences
}

const PACKAGES = join(__dirname, '../../../../../..')
const EXAMPLE = readFileSync(join(__dirname, 'readme-example.ts'), 'utf8').trimEnd()

describe('the README example', () => {
  it.each([
    ['@molecule/api-text-provenance-overlap', 'api/bonds/text-provenance/overlap'],
    ['@molecule/api-text-provenance', 'api/core/text-provenance'],
    ['@molecule/api-agent-transcript', 'api/core/agent-transcript'],
    ['@molecule/api-agent-transcript-autodetect', 'api/bonds/agent-transcript/autodetect'],
  ])('is a module @example of %s, verbatim', (_name, dir) => {
    const examples = moduleExamples(join(PACKAGES, dir, 'src/index.ts'))
    expect(examples).toContain(EXAMPLE)
    expect(examples[0].length).toBeLessThan(750)
  })
})

describe('the Quick Start worked example in src/index.ts', () => {
  it('matches exact verified numbers, keeps user-echoed text human, and attributes AI prompt and model', () => {
    const indexPath = join(__dirname, '..', 'index.ts')
    const indexSource = readFileSync(indexPath, 'utf8')
    const [quickStart] = moduleExamples(indexPath)
    expect(quickStart.length).toBeLessThan(750)
    expect(quickStart).toContain(
      "text: '## User\\nUse: Why logs first.\\n\\n## Assistant (gpt-5.4)\\nWhy logs first.\\n\\nLogs show what really ran.\\n'",
    )
    expect(quickStart).toContain(
      "paragraphs: ['My lead.', 'Why logs first.', 'Logs show what really ran.']",
    )
    expect(quickStart).toContain('// 0.5 5 10')

    const remarksStart = indexSource.indexOf('@remarks')
    const remarksEnd = indexSource.indexOf('@module')
    expect(remarksStart).toBeGreaterThan(0)
    expect(indexSource.slice(remarksStart, remarksEnd)).not.toContain('—')
    expect(quickStart).not.toContain('—')

    setReader(autodetect)
    setAttribution(createProvider())

    const session = readTranscript({
      text: '## User\nUse: Why logs first.\n\n## Assistant (gpt-5.4)\nWhy logs first.\n\nLogs show what really ran.\n',
    })
    const res = attributeText({
      paragraphs: ['My lead.', 'Why logs first.', 'Logs show what really ran.'],
      sessions: [session],
    })

    expect(res.words).toBe(10)
    expect(res.aiWords).toBe(5)
    expect(res.aiShare).toBe(0.5)
    expect(res.prompts).toEqual(['Use: Why logs first.'])
    expect(res.paragraphs).toEqual([
      { index: 0, origin: 'human', words: 2, aiWords: 0 },
      { index: 1, origin: 'human', words: 3, aiWords: 0 },
      {
        index: 2,
        origin: 'ai',
        words: 5,
        aiWords: 5,
        prompt: 'Use: Why logs first.',
        model: 'gpt-5.4',
        source: { session: 0, turn: 1 },
      },
    ])
  })
})

const LEAD = 'I asked an agent why I open the log before the code, and I kept what it wrote.'
const AI_ONE =
  'When debugging, logs are your most direct window into what the code actually did. Before diving into source code, read the logs because they reveal the execution path, state transitions, and where things diverged from expectations. Logs show you the timeline of events — the order in which things happened, the values that flowed through the system, and the exact point where something broke. Source code tells you what could happen; logs tell you what did happen.'
const AI_TWO =
  "Reading logs first saves you from overthinking. You won't waste time tracing through conditional branches the code never hit, or wondering about race conditions that didn't occur. Logs compress hours of mental simulation into seconds. Once you know the actual failure point from the logs, you can jump directly to the relevant code section and understand why it failed in that specific scenario."
const AI_LIST = [
  '- Log context is temporal — it captures the full sequence of events leading up to the failure, which code inspection alone cannot reconstruct.',
  '- Logs eliminate false paths — they rule out entire categories of bugs immediately, letting you focus your code review on what actually matters.',
].join('\n')
const CODE = '```sh\ntail -f /var/log/app.log\n\ngrep ERROR /var/log/app.log\n```'
const CLOSING = 'That is the whole habit, and it has never once let me down.'
const PROMPT =
  'Reply with a markdown heading "## Why logs first", then two short paragraphs about reading logs before code, one with bold words, then a bullet list of two items. Do not use any tools.'

const POST_BLOCKS = [LEAD, '## Why logs first', AI_ONE, AI_TWO, AI_LIST, CODE, CLOSING]

describe('running it on a post with a real Claude Code export', () => {
  let root: string
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'provenance-example-'))
    mkdirSync(join(root, 'transcripts/logs/archive'), { recursive: true })
    copyFileSync(
      join(__dirname, 'fixtures/claude-code-export.txt'),
      join(root, 'transcripts/logs/claude-code-export.txt'),
    )
    writeFileSync(join(root, 'transcripts/logs/README.md'), '# How this post was written\n')
  })
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  it('marks the AI paragraphs with the prompt as typed and the model, and the rest human', () => {
    const map = postProvenance(POST_BLOCKS, join(root, 'transcripts/logs'), [
      'claude-code-export.txt',
    ])
    expect(map.spans.map((s) => s.origin)).toEqual([
      'human', // the person's lead
      'human', // the heading: its words are in the person's prompt
      'ai',
      'ai',
      'ai',
      'human', // the code block is not in the transcript
      'human',
    ])
    for (const span of map.spans.filter((s) => s.origin === 'ai')) {
      expect(span).toEqual({ text: span.text, origin: 'ai', prompt: PROMPT, model: 'Haiku 4.5' })
    }
    expect(map.spans[0]).toEqual({ text: LEAD, origin: 'human' })
    expect(map.prompts).toEqual([PROMPT])
    expect(map.aiWords).toBeGreaterThan(0)
    expect(map.aiShare).toBeCloseTo(map.aiWords / map.words)
    expect(map.aiShare).toBeGreaterThan(0.7)
  })

  it('writes provenance.json with every ai span carrying its own prompt and model', () => {
    const out = join(root, 'dist/logs/provenance.json')
    writeProvenance(
      out,
      postProvenance(POST_BLOCKS, join(root, 'transcripts/logs'), ['claude-code-export.txt']),
    )
    const written = JSON.parse(readFileSync(out, 'utf8'))
    expect(written.spans).toHaveLength(7)
    expect(written.spans.filter((s: { prompt?: string }) => s.prompt === PROMPT)).toHaveLength(3)
    expect(Object.keys(written)).toEqual(['aiShare', 'words', 'aiWords', 'prompts', 'spans'])
  })

  it('reads a post with no declared transcripts as 100% human, with no prompt or model keys', () => {
    const map = postProvenance([LEAD, CLOSING], join(root, 'transcripts/notes'), [])
    expect(map).toMatchObject({ aiShare: 0, aiWords: 0, prompts: [] })
    expect(map.spans).toEqual([
      { text: LEAD, origin: 'human' },
      { text: CLOSING, origin: 'human' },
    ])
  })

  it('rejects missing or unrecognized declared transcript files loudly', () => {
    expect(() =>
      postProvenance(POST_BLOCKS, join(root, 'transcripts/logs'), ['README.md']),
    ).toThrow()
    expect(() =>
      postProvenance(POST_BLOCKS, join(root, 'transcripts/logs'), ['../escape.txt']),
    ).toThrow()
  })
})
