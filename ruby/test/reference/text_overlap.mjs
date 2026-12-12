import { provider, words, shingles } from '@molecule/api-text-provenance-overlap'
const text = 'Red sand on a summer walk'
const sessions = [
  {
    model: 'first',
    turns: [
      { role: 'user', text: 'Write about red sand on a beach' },
      {
        role: 'assistant',
        text,
        files: [{ text: '[The lighthouse](https://example.test) casts long shadows.' }],
      },
    ],
  },
  {
    model: 'second',
    turns: [
      { role: 'user', text: 'Revise the draft' },
      { role: 'assistant', text, model: 'third', files: [] },
      { role: 'assistant', text, files: [{ text: 'The sky turned orange and blue.' }] },
    ],
  },
]
const paragraphs = [
  text,
  'A summer walk',
  'sand on',
  'the lighthouse',
  'The lighthouse casts long shadows',
  '#!',
  'the sky turned red',
  'The sky turned orange and blue.',
  '**Ｔｈｅ** sky turned orange. https://example.test/path',
  '日本語 123 café',
  'Revise the draft',
  'text by me',
]
const values = paragraphs.map((p) => [p, words(p), shingles(words(p)), shingles(words(p), 2)])
const cases = []
for (const minAiShare of [0, 0.2, 0.5, 0.9, 1, undefined]) {
  for (const data of [sessions, [], sessions.slice(0, 1)]) {
    const input = { sessions: data, paragraphs, options: { minAiShare } }
    cases.push([input, provider.attribute(input)])
  }
}
const empty = { sessions: [], paragraphs: [] }
cases.push([empty, provider.attribute(empty)])
console.log(JSON.stringify({ values, cases }))
