import { provider } from '@molecule/api-text-provenance-overlap'
const user = (text) => ({ role: 'user', text })
const assistant = (text, files = []) => ({
  role: 'assistant',
  text,
  files: files.map((text) => ({ text })),
})
const sessions = [
  {
    model: 'model-a',
    turns: [
      assistant('no preceding prompt'),
      user('Reuse these three words, please.'),
      assistant('Reuse these three words with new content and a short quote.', [
        '**File** with a phrase.',
        'The final paragraph!',
      ]),
      assistant('the final paragraph'),
    ],
  },
  {
    model: 'model-b',
    turns: [
      user('make it short'),
      {
        ...assistant(
          'The final paragraph, with a [link](https://example.com) and ＣＡＦÉ. Unique.',
        ),
        model: 'model-c',
      },
      user('0'),
      assistant('Second prompt written here.'),
    ],
  },
]
const paragraphs = [
  '',
  'https://example.com/path',
  'a short',
  'three words',
  'new content is unrelated',
  'Reuse these three words with new content!',
  'File with a phrase',
  'The final paragraph',
  'A LINK and cafe\u0301',
  'unique',
  'the final paragraph plus some other words',
  'no preceding prompt',
  'prompt written here',
  'Short quote and new content',
  'Unrelated prose',
]
const inputs = [
  { sessions: [], paragraphs: [] },
  { sessions: [], paragraphs },
  {
    sessions: [{ turns: [assistant('words without a model')] }],
    paragraphs: ['words without a model'],
  },
  ...[0, 0.2, 0.5, 0.7, 1, undefined].flatMap((minAiShare) =>
    [sessions, sessions.slice(0, 1), sessions.slice().reverse()].map((sessions) => ({
      sessions,
      paragraphs,
      options: { minAiShare },
    })),
  ),
]
console.log(JSON.stringify(inputs.map((input) => ({ input, result: provider.attribute(input) }))))
