import { readFileSync, readdirSync } from 'node:fs'
const formats =
  'cursor markdown-chat molecule-ide aider codex claude-code cline copilot-chat gemini-cli opencode pi autodetect'.split(
    ' ',
  )
const inputs = [
  {},
  ...[
    '{}',
    '[]',
    '{',
    'hello',
    '\n\n',
    'User: hello',
    '## User\nhello\nAssistant: hi',
    'user: Hello\nbot: YES\nBot: NO\n---',
    '## User\n~~~/\n## Assistant\n~~~',
    '**YOU**: a\n**Agent:** b\n```\n**You:** c\n```',
    '**human** a\n**ai** b',
    '# X\n_Exported on today from Cursor (9)_\n**User**\nA\n---\n**User**\nB\n**Cursor**\nC',
    '# aider chat started at 2025-01-02 10:11:12\n#### hi  \nx.txt\n```\nhello\n```\n> Applied edit to x.txt  \n> Applied edit to missing  ',
    JSON.stringify([
      { role: 'user', content: 'hi' },
      {
        role: 'assistant',
        content: 'reply',
        toolCalls: [
          {
            name: 'write_file',
            input: { path: 'x', content: '[elided 123 chars; the file is on disk]' },
          },
          {
            name: 'edit_file',
            input: { path: 'x', replacements: [{ new_string: 'a' }, { new_string: 'b' }] },
          },
        ],
      },
    ]),
  ].map((text) => ({ text, fileName: 'example.md' })),
]
inputs[0].text = ''
const lines = (...rows) => rows.map((r) => JSON.stringify(r)).join('\n')
const user = (id, content) => ({ id, type: 'user', content })
const pi = (id, parentId, content) => ({
  id,
  parentId,
  type: 'message',
  message: { role: 'user', content },
})
const gemini = { sessionId: 'fixture', projectHash: 'project', startTime: 'now' }
const patch = '*** Begin Patch\n*** Add File: a\n+first\n*** Update File: b\n+second\n*** End Patch'
for (const text of [
  lines(
    { type: 'session_meta', payload: { cli_version: '3' } },
    {
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: '<session_info>hidden</session_info>' },
          { type: 'input_text', text: 'request' },
        ],
      },
    },
    {
      type: 'response_item',
      payload: { type: 'function_call', arguments: JSON.stringify({ input: patch }) },
    },
  ),
  lines(
    { type: 'session', id: 's', cwd: '/', version: 3 },
    pi('a', null, 'root'),
    pi('b', 'a', 'other'),
    pi('c', 'a', 'chosen'),
  ),
  lines(
    { type: 'session', id: 's', cwd: '/', version: 1 },
    pi('a', 'c', 'first'),
    pi('c', 'a', 'cycle'),
  ),
  lines(
    gemini,
    user('one', 'hello'),
    user('two', 'remove'),
    { $rewindTo: 'two' },
    { id: '3', type: 'gemini', content: [{ text: 'internal', thought: true }, { text: 'answer' }] },
  ),
  lines(
    gemini,
    user('one', 'remove'),
    { $set: { messages: [user('new', 'reset')], startTime: 'later' } },
    user('new', 'edited'),
  ),
  lines(gemini, user('one', 'remove'), { $rewindTo: 'none' }, user('two', 'keep')),
  lines(
    { type: 'user', uuid: '1', message: { content: '<system-reminder>skip' } },
    {
      type: 'assistant',
      message: {
        model: 'fixture',
        content: [
          {
            type: 'tool_use',
            name: 'MultiEdit',
            input: { file_path: 'path', edits: [{ new_string: 'a' }, { new_string: 'b' }] },
          },
        ],
      },
    },
  ),
  JSON.stringify([
    { type: 'say', ts: 42, say: 'task', text: 'go' },
    {
      type: 'ask',
      ts: 43,
      ask: 'tool',
      text: JSON.stringify({ path: 'test', tool: 'editedExistingFile', diff: patch }),
    },
  ]),
  JSON.stringify({
    messages: [
      {
        role: 'assistant',
        toolCalls: [{ name: 'edit_file', input: { path: 'path', new_string: 'change' } }],
      },
    ],
  }),
])
  inputs.push({ text })
for (const entry of formats.slice(0, -1)) {
  const url = new URL(
    '../../packages/api/bonds/agent-transcript/' + entry + '/src/__tests__/fixtures/',
    import.meta.url,
  )
  for (const fileName of readdirSync(url).sort()) {
    const text = readFileSync(new URL(fileName, url), 'utf8')
    for (const variant of [
      text,
      text.replaceAll('\n', '\r\n'),
      text.slice(0, Math.floor(text.length * 0.52)),
    ])
      inputs.push({ text: variant, fileName })
  }
}
const checks = {}
for (const format of formats) {
  const { provider } = await import('@molecule/api-agent-transcript-' + format)
  checks[format] = {
    label: provider.label,
    format: provider.format,
    cases: inputs.map((input) => {
      const detect = provider.detect(input)
      try {
        return { detect, session: provider.read(input) }
      } catch (error) {
        return { detect, error: error.message }
      }
    }),
  }
}
console.log(JSON.stringify({ inputs, checks }))
