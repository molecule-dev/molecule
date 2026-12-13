import * as S from '@molecule/api-ai-summarization-llm'
import { setProvider } from '@molecule/api-ai'
const path = process.argv[2]
const out = { cases: [], helpers: [] }
let calls, parts
const chat = {
  async *chat(params) {
    calls.push(structuredClone(params))
    const text = parts.shift()
    if (text === 'error') {
      yield { type: 'error', message: 'declined' }
      return
    }
    yield { type: 'text', content: text }
    yield { type: 'done', usage: { inputTokens: 7, outputTokens: 4 } }
  },
}
setProvider(chat)
setProvider('named', chat)
for (const [params, replies] of [
  [{}, ['  Normal text  ']],
  [{ format: 'bullets', maxLength: 4, focus: 'cost', provider: 'named' }, ['- First\n- Second']],
  [{ format: 'tldr' }, [' **TL;DR:** Hello. Another.']],
  [
    { maxWords: 7, model: 'fixture', focus: 'news' },
    ['unfinished', 'This summary ends with the.', 'Good now.'],
  ],
  [
    { maxWords: 3, sentences: 2, attempts: 2 },
    ['One. Two three four.', 'Several extra words in this one.'],
  ],
  [{ maxWords: 2, attempts: 2 }, ['Four words here now.', 'Three words here.']],
  [{ maxWords: 1 }, ['unfinished', 'no stop', '']],
  [{ provider: 'absent' }, []],
  [{}, ['error']],
  [
    { maxWords: 200, attempts: 0 },
    ['<think>discard</think> [Site](https://example.test) **news**.'],
  ],
]) {
  const input = { text: 'A sample paragraph.', ...params }
  calls = []
  parts = [...replies]
  let result
  try {
    result = await S.provider.summarize(input)
  } catch (e) {
    result = { error: e.message }
  }
  out.cases.push({ input, calls, replies, result })
}
for (const raw of [
  '<thinking>none</thinking> **Summary**: “New _test_.”',
  'TLDR — Title. Second.',
  'One? “Two.” And this.',
  '[One](url) is **ready**.',
  'One. 123. A.',
  'No stop',
  'It is the.',
  '',
]) {
  const clean = S.cleanSummary(raw)
  out.helpers.push({
    raw,
    clean,
    words: S.countWords(clean),
    two: S.firstSentences(clean, 2),
    cap: S.meetsCap(clean, 5),
  })
}
calls = []
const cache = S.createFileSummaryCache(path)
const p = { text: '  Hello   world!  ', maxWords: 5, model: 'demo' }
parts = ['Cached phrase.']
const first = await S.summarizeCached(p, { cache, summarizer: S.provider })
cache.save()
const reopened = S.createFileSummaryCache(path)
out.cache = {
  p,
  first,
  entries: reopened.entries(),
  second: await S.summarizeCached(
    { ...p, text: 'Hello world!' },
    { cache: reopened, summarizer: S.provider },
  ),
}
console.log(JSON.stringify(out))
