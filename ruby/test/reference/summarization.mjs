import {
  createProvider,
  createFileSummaryCache,
  summarizeCached,
  summaryKey,
  cleanSummary,
  countWords,
  firstSentences,
  meetsCap,
} from '@molecule/api-ai-summarization-llm'
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const dir = mkdtempSync(join(tmpdir(), 'summary-'))
const file = join(dir, 'summary.json')
async function run(options, replies) {
  const input = { text: '  Apples\n ripen.  ', ...options }
  const calls = []
  const aiProvider = {
    async *chat(request) {
      calls.push(structuredClone(request))
      const reply = replies[calls.length - 1]
      if (reply === undefined) throw new Error('answer missing')
      if (reply === null) {
        yield { type: 'error', message: 'no quota' }
        return
      }
      yield { type: 'thinking', content: 'ignored' }
      yield { type: 'text', content: reply.slice(0, 3) }
      yield { type: 'text', content: reply.slice(3) }
      yield {
        type: 'done',
        usage: { inputTokens: calls.length, outputTokens: 4, extra: calls.length },
      }
    },
  }
  const summarizer = createProvider({ aiProvider, model: 'fixture' })
  writeFileSync(file, '{')
  const cache = createFileSummaryCache(file)
  let outcome
  try {
    outcome = await summarizeCached(input, { cache, summarizer })
  } catch (err) {
    outcome = { error: err.message }
  }
  cache.save()
  const saved = readFileSync(file, 'utf8')
  const loaded = createFileSummaryCache(file)
  const hit = loaded.get(summaryKey(input))
    ? await summarizeCached({ ...input, text: 'Apples ripen.' }, { cache: loaded, summarizer })
    : null
  return { input, replies, calls, outcome, saved, hit }
}
const samples = [
  '',
  '  ',
  'Incomplete',
  'Hi. Done! “Test?” (Next.)',
  'TL;DR: “It works!”',
  '<think>not\nthis</think> **Summary**: __Test.__',
  '**TLDR** — [Joe](url) uses `code` and *markup*.',
  'This is the.',
  'Short. incomplete',
  '😀 nonbreaking\tspace!',
  'Mix? lower. A.',
  '"He said." And then?',
]
const text = samples.map((raw) => [
  raw,
  cleanSummary(raw),
  countWords(raw),
  firstSentences(raw, 1),
  firstSentences(raw, 2),
  meetsCap(raw),
  meetsCap(raw, 3),
])
const cases = [
  await run({}, ['  simple  ']),
  await run({ format: 'bullets', model: 'custom', maxLength: 30, focus: 'market' }, [
    '- one\n- two',
  ]),
  await run({ format: 'tldr' }, ['bad', 'Ends with the.', 'TL;DR: It works. More.']),
  await run({ maxWords: 4, focus: 'fruit' }, [
    'Here is a very long answer.',
    '**Summary**: Apples ripen.',
  ]),
  await run({ maxWords: 4, sentences: 2, attempts: 1 }, ['One. Two three four five.']),
  await run({ maxWords: 2, attempts: 2 }, ['Far too many words.', 'This is shorter.']),
  await run({ maxWords: 220, attempts: 0 }, ['no punctuation']),
  await run({ sentences: 2 }, ['First. Second! Third?']),
  await run({ format: 'tldr' }, ['', '', '']),
  await run({}, [null]),
]
rmSync(dir, { recursive: true })
console.log(JSON.stringify({ cases, text }))
