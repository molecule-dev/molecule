import { provider } from '@molecule/api-text-provenance-overlap'
const answer = (text, model, ...files) => ({
  role: 'assistant',
  text,
  model,
  files: files.map((text) => ({ text })),
})
const prompt = (text) => ({ role: 'user', text, files: [] })
const samples = [
  {
    model: 'first',
    turns: [
      prompt('red green blue gold'),
      answer(
        'blue gold silver orange violet',
        'turn',
        'the tree grows green leaves',
        'saved file contents here',
      ),
      prompt('one word'),
      answer('blue gold silver orange violet'),
    ],
  },
  {
    model: 'second',
    turns: [
      answer('blue gold silver orange violet'),
      prompt('copied user words here'),
      answer(
        'copied user words here extra content',
        undefined,
        'red green blue gold',
        'saved file contents here',
      ),
    ],
  },
  {
    turns: [
      prompt(''),
      answer('ΚΟΣΜΟΣ ΑΘΗΝΑΣ ΔΗΜΟΣ'),
      answer('ＦＵＬＬ ⑴ １２３ élève 𐐀 中文 Ⅳ İPEK'),
      answer('the tree grows green leaves', undefined, 'the tree', 'the tree'),
    ],
  },
  { turns: [] },
]
const paragraphs = [
  'κόσμος αθηνας δημος',
  'κοσμος αθηνας δημος',
  '',
  ' ... ',
  'one',
  'one word',
  'the tree',
  'red green blue gold',
  'blue gold silver orange violet',
  'blue gold silver orange violet mixed in these six other words',
  'user words here extra',
  'saved file contents here',
  'blue gold',
  'red',
  'the tree grows green leaves',
  '[BLUE](https://example.invalid) gold ![silver](file) orange violet',
  'https://example.invalid/path extra text',
  'ＦＵＬＬ ⑴ １２３ élève 𐐀 中文 Ⅳ İPEK',
  'copied user words here',
  'copied user words here extra content',
  'blue gold silver blue gold silver',
  'the TREE,,,GROWS ...green LEAVES',
]
const cases = []
for (const sessions of [
  [],
  [samples[0]],
  [samples[1]],
  samples,
  samples.toReversed(),
  [samples[2], samples[1], samples[2]],
])
  for (const minAiShare of [undefined, 0, 0.2, 0.5, 0.75, 1, 1.1])
    for (const texts of [paragraphs, [], paragraphs.slice(1, 5)]) {
      const input = { sessions, paragraphs: texts, options: { minAiShare } }
      cases.push({ input, expected: provider.attribute(input) })
    }
console.log(JSON.stringify(cases))
