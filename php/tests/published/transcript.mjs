const { provider } = await import('@molecule/api-agent-transcript-' + process.argv[2])
const messages = [
  { role: 'user', timestamp: '2026-01-03', content: ' start ' },
  {
    role: 'assistant',
    content: 'First',
    model: 'test',
    toolCalls: [{ name: 'write_file', input: { path: 'a.txt', content: 'line' } }],
  },
  { role: 'user', content: '[auto-continue]' },
  { role: 'user', content: 'omit', hidden: true },
  {
    role: 'assistant',
    content: 'Second',
    toolCalls: [
      {
        name: 'edit_file',
        input: { path: 'a.txt', replacements: [{ new_string: 'hi' }, { new_string: '' }] },
      },
      {
        name: 'write_file',
        input: { path: 'b.txt', content: '[elided 124 chars; the file is on disk]' },
      },
    ],
  },
  { role: 'user', content: 'again' },
  { role: 'assistant', model: 'test', content: 'ok' },
]
const texts = [
  '# Codex conversation\n## User\nhello\n## Activity\n    Add: file\n    first\n    Update {x}: something\n    +line\n    -gone\n    Delete: other\n## Assistant\nDone',
  ...[false, true].map((quoted) => {
    const patch =
      '*** Begin Patch\n*** Add File: a\n+hello\n+\n*** Update File: b\n*** Move to: c\n+new\n-old\n*** End Patch'
    return [
      { type: 'session_meta', payload: { cli_version: '1', timestamp: '2026-01-03' } },
      { type: 'turn_context', payload: { model: 'test' } },
      {
        type: 'response_item',
        timestamp: '2026-01-04',
        payload: {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: '<context>value</context>' },
            { type: 'input_text', text: 'start' },
          ],
        },
      },
      {
        type: 'response_item',
        payload: {
          type: 'function_call',
          arguments: quoted ? JSON.stringify({ input: patch }) : patch,
        },
      },
      {
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'okay' }],
        },
      },
    ]
      .map((x) => JSON.stringify(x))
      .join('\n')
  }),
  '# aider chat started at 2026-02-01 02:03:04\n> Main model: sample with whole  \n#### start  \n\nfile.txt\n```txt\ncontent\n```\n> Applied edit to file.txt  \n> Applied edit to other  ',
  '# aider chat started at 2026-02-01 02:03:04\n#### /clear  \n\n#### change  \n\nsrc/a.txt\n```\n<<<<<<< SEARCH\nold\n=======\nnew\n>>>>>>> REPLACE\n```\n> Applied edit to a.txt  \n# aider chat started at 2026-02-01 03:03:04\n#### again  \nreply',
  '',
  'not a transcript',
  '{',
  '[]',
  '{"messages":[{}]}',
  '## User\nhello\n---\n\n## Assistant\nHi\n---',
  '**User:** one\r\n**Human** two\r\n**AI**: three\n~~~md\n**User**: example\n~~~',
  'You: hello\nAI: reply\nUser: \nBot: followup',
  'User: question\n## Assistant\nanswer',
  '~~~\nUser: test\nAssistant: test\n~~~',
  '# Chat\n\n_Exported on today from Cursor (2.1)_\n\n**User**\nHi\n---\n**Cursor**\nhello\n---\n**Cursor**\nagain',
  '# Log\r\n_Exported on Friday from Cursor_\r\n**User**\r\nfirst',
  JSON.stringify(messages),
  JSON.stringify({ messages, createdAt: '2026-01-01', projectId: 'p' }),
  JSON.stringify({
    messages: [...messages, { role: 'assistant', model: 'other', content: 'extra' }],
  }),
  JSON.stringify([
    {
      role: 'assistant',
      blocks: [],
      toolCalls: [{ name: 'edit_file', input: { path: 'file', new_string: 'new' } }],
    },
  ]),
  JSON.stringify([{ role: 'user', content: 'generic chat' }]),
]
const cases = texts.map((text, i) => {
  const input = i % 2 ? { text, fileName: 'example.txt' } : { text }
  const detect = provider.detect(input)
  try {
    return { input, detect, result: provider.read(input) }
  } catch (error) {
    return { input, detect, error: error.message }
  }
})
console.log(JSON.stringify({ format: provider.format, label: provider.label, cases }))
