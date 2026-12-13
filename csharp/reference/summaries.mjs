import { text as readStdin } from 'node:stream/consumers'
import * as summary from '@molecule/api-ai-summarization-llm'
import { setProvider } from '@molecule/api-ai'
const file = await readStdin(process.stdin)
if (file.endsWith('native.json')) {
  const cache = summary.createFileSummaryCache(file)
  console.log(JSON.stringify(cache.entries()))
} else {
  const samples = [
    '',
    'lower case',
    'Two words. More words!',
    'Summary: **one two three!**',
    'TL;DR — __test.__',
    '<think>private</think> [Site](https://example.test) launched.',
    '`foo` and **bar** ran.',
    'Next is the.',
    '"Turn it off!" She left. And?',
    'A small   test. unfinished',
    '**Summary**: “Multiple _terms_ (here).”',
    'One... One! Two?',
    '<thinking>detail\n</thinking>text.',
    "A. 1. 'B.' C.",
  ]
  const helpers = []
  for (const raw of samples)
    for (const n of [0, 1, 2, 3])
      for (const cap of [0, 2, 4, 10]) {
        const cleaned = summary.cleanSummary(raw),
          first = summary.firstSentences(cleaned, n)
        helpers.push({
          raw,
          n,
          cap,
          cleaned,
          first,
          within: summary.meetsCap(first, cap),
          count: summary.countWords(cleaned),
        })
      }
  const rows = []
  let row
  function chat(name) {
    return {
      name,
      async *chat(options) {
        const answer = row.answers[Math.min(row.calls.length, row.answers.length - 1)]
        row.calls.push({ name, options: structuredClone(options) })
        if (answer === null) {
          yield { type: 'error', message: 'failure' }
          return
        }
        yield { type: 'text', content: answer }
        yield { type: 'done', usage: { inputTokens: 9, outputTokens: 4, totalTokens: 13 } }
      },
    }
  }
  setProvider('named', chat('named'))
  setProvider(chat('default'))
  const cache = summary.createFileSummaryCache(file)
  async function run(part, answers = ['  Done.  '], config = {}, cached = false) {
    const input = { text: '  Original\n  text.', ...part }
    row = { input, answers, config, cached, calls: [], outcome: {}, key: summary.summaryKey(input) }
    try {
      const summarizer = summary.createProvider(config)
      row.outcome.value = cached
        ? await summary.summarizeCached(input, { cache, summarizer })
        : await summarizer.summarize(input)
    } catch (e) {
      row.outcome.error = e.message
    }
    rows.push(row)
  }
  for (const format of ['paragraph', 'tldr', 'bullets'])
    for (const provider of ['named', 'missing', ''])
      await run({ format, provider, focus: 'facts', maxLength: 20 }, undefined, {
        model: 'fixture',
      })
  for (const raw of samples)
    for (const sentences of [1, 2]) await run({ sentences, maxWords: 3, attempts: 2 }, [raw])
  for (const answers of [
    ['no punctuation', 'Works.'],
    ['One two three four five.', 'Another very long sentence.', 'Fits.'],
    ['One works. Next works.', 'No'],
    ['', ''],
    [null],
  ])
    await run({ sentences: 2, maxWords: 2, attempts: 2, focus: 'work', model: 'test' }, answers, {
      aiProvider: 'named',
    })
  for (const part of [
    {},
    { text: 'Original text.' },
    { maxWords: 2 },
    { maxWords: 1, attempts: 1 },
    { format: 'tldr' },
    { format: 'tldr' },
  ])
    await run(part, ['Summary: Working now.'], {}, true)
  cache.save()
  console.log(JSON.stringify({ helpers, rows, entries: cache.entries() }))
}
