import { provider, words, shingles, SHINGLE } from '@molecule/api-text-provenance-overlap'
const text = [
  'alpha beta gamma delta',
  'Alpha beta',
  'BETA',
  'new file content',
  'ask me later today',
  'A new file content is ready',
  'alpha beta gamma delta today',
  '[alpha](https://a) β ΓΔ',
  'ﬁle TEXT ① １２３ ΑΣ',
  'http://example.test/x',
  'https://example.test/x end',
  '![Page title](asset.png)',
  'hi 😄 한국어',
  'اَلْعَرَبِيَّةُ 日本語　ΕΛΛΆΔΑ',
  '',
  'my own words and more',
  'prompt 2',
  'alpha alpha alpha alpha',
  'beta gamma delta extra sample',
  'bêta ČÍSLO 123.456',
]
const inputs = Array.from({ length: 168 }, (_, i) => {
  const sessions = Array.from({ length: i % 5 }, (_, s) => ({
    format: 'json',
    harness: 'test',
    model: s % 2 ? 'session-model' : undefined,
    turns: Array.from({ length: 1 + ((i + s) % 9) }, (_, t) => ({
      role: (i + t) % 3 ? 'assistant' : 'user',
      text: text[(i + t) % text.length],
      files: [
        {
          path: 'note',
          kind: 'create',
          text: s % 2 ? 'new file content' : text[(t + s * 3) % text.length],
          complete: true,
        },
      ],
      model: t % 2 ? 'turn-model' : undefined,
    })),
  }))
  const input = {
    sessions,
    paragraphs: [...text, ...text.map((p, j) => p + ' ' + text[(j + i) % text.length])],
    options: { minAiShare: [0, 0.2, 0.5, 0.7, 1, 1.1, undefined][i % 7] },
  }
  return { input, result: provider.attribute(input) }
})
process.stdout.write(
  JSON.stringify({
    size: SHINGLE,
    inputs,
    parsed: text.map((t) => ({
      t,
      words: words(t),
      shingles: Array.from({ length: 7 }, (_, i) => shingles(words(t), i)),
    })),
  }),
)
