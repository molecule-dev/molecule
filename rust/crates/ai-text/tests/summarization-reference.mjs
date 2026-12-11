import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const module = pathToFileURL(process.argv[2])
const { setProvider } = await import(new URL('../../api-ai/dist/index.js', module))
const {
  cleanSummary,
  countWords,
  createFileSummaryCache,
  createProvider,
  firstSentences,
  meetsCap,
  summarizeCached,
  summaryKey,
} = await import(module)

const samples = [
  '<thinking>Ignored.</thinking> **Summary:** “The rust fixture returns `bytes`.”',
  '__“Summary from rust.”__',
  'TL;DR: **Rust tests pass.** Trailing fragment',
  'TL;DR — _Rust_ *uses* [fixtures](https://example.test) and **runs** checks.',
  '\uFEFFRust\uFEFFpasses.\u00A0Next it can finish.\uFEFF',
  'Rust\u0085shares inputs. Next it finishes.',
  'The first sentence.\t  "The second one." A trailing fragment',
  'The first sentence.\n\nThe second sentence.',
  'The first sentence.  ""The next is doubly quoted."',
  'An unfinished sentence ends in.',
  'The rust fixture ends .',
  'Rust uses _underscore_ punctuation, _outside_.',
  'Rust strips **only public material**.\n',
  'The trailing fragment has no punctuation',
  '  ',
]
const utilities = samples.map((text) => ({
  text,
  clean: cleanSummary(text),
  words: countWords(text),
  sentences: firstSentences(text, 2),
  withinCap: meetsCap(text, 7),
  cacheKey: summaryKey({ text }),
}))

const cases = [
  {
    input: { format: 'bullets', maxLength: 14, focus: 'the rust fixture' },
    replies: ['\uFEFF- Rust passes.\n- The next test passed.\uFEFF'],
  },
  {
    input: { maxWords: 6, sentences: 1, attempts: 2, model: 'rust-requested' },
    replies: [
      'The rust fixture output uses too many words.',
      '**Summary:** Rust composes fixtures safely.',
    ],
  },
  {
    input: { maxWords: 5, sentences: 2, attempts: 2 },
    replies: [
      'Rust reads fixtures. The verifier exercises isolated provider startup.',
      'Rust checks metadata. The socket serves a query.',
    ],
  },
  {
    input: { maxWords: 1, attempts: 2 },
    replies: ['The first rust reply.', 'Another full rust reply.'],
  },
  {
    input: { format: 'tldr', attempts: 2 },
    replies: ['Rust no answer', 'Still no closing punctuation'],
    error: 'no-summary',
  },
  { input: { provider: '' }, config: 'named', replies: ['The default rust provider ran.'] },
  { input: {}, config: 'named', replies: ['The named rust provider ran.'] },
  {
    input: { provider: 'rust-missing' },
    config: 'direct',
    replies: ['The directly configured provider ran.'],
  },
  { input: { provider: 'rust-missing' }, replies: [], error: 'provider' },
]

const comparisons = []
for (const example of cases) {
  const input = { text: 'The synthetic rust fixture has tasks and summaries.', ...example.input }
  const calls = []
  let attempt = 0
  const makeChat = (name) => ({
    name,
    async *chat({ system, model, stream, maxTokens, messages }) {
      calls.push({ name, system, model, stream, maxTokens, messages: structuredClone(messages) })
      const content = example.replies[attempt++]
      assert.equal(typeof content, 'string')
      yield { type: 'text', content }
      yield { type: 'usage', usage: { inputTokens: 37, outputTokens: 29 } }
      yield { type: 'done', usage: { inputTokens: 17, outputTokens: 9 } }
    },
  })
  setProvider(makeChat('rust-default'))
  setProvider('rust-named', makeChat('rust-named'))
  const aiProvider =
    example.config === 'direct'
      ? makeChat('rust-direct')
      : example.config === 'named'
        ? 'rust-named'
        : undefined
  const summarizer = createProvider({ aiProvider, model: 'rust-default-model' })
  assert.equal(summarizer.name, 'llm')
  let expected
  let failed = false
  try {
    expected = await summarizer.summarize(input)
  } catch (error) {
    assert.equal(typeof example.error, 'string')
    assert.ok(!error.message.includes(input.text))
    expected = example.error
    failed = true
  }
  assert.equal(failed, typeof example.error === 'string')
  comparisons.push({
    input,
    replies: example.replies,
    config: example.config,
    calls,
    expected,
    cacheKey: summaryKey(input),
  })
}
const cache = createFileSummaryCache(process.argv[3])
const rustHit = await summarizeCached({ text: 'rust cached source' }, { cache })
assert.equal(rustHit.cached, true)
assert.equal(rustHit.summary, 'The Rust cache wrote this summary.')
const nodeMiss = await summarizeCached(
  { text: 'rust published cache source' },
  {
    cache,
    summarizer: {
      async summarize() {
        return { summary: 'The published cache wrote this summary.' }
      },
    },
  },
)
assert.equal(nodeMiss.cached, false)
cache.save()
process.stdout.write(JSON.stringify({ utilities, comparisons, nodeCacheKey: nodeMiss.key }))
