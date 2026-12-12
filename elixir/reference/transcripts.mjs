const cursor =
  '# Topic\r\n\r\n_Exported on today from Cursor (2.1)_\r\n\r\n**User**\r\nhello\n---\n**Cursor**\nA\n---\n**Cursor**\nB\n---'
const conversation = [
  { role: 'user', content: ' hi ', timestamp: '2026-03-01' },
  {
    role: 'assistant',
    content: 'answer',
    model: 'm1',
    toolCalls: [
      {
        name: 'write_file',
        input: { path: 'x', content: '[elided 123 chars; the file is on disk]' },
      },
      { name: 'write_file', input: { path: 'z', content: 'file' } },
    ],
  },
  { role: 'user', content: '[project-context] internal' },
  {
    role: 'assistant',
    content: ' two ',
    toolCalls: [
      {
        name: 'edit_file',
        input: { path: 'x', replacements: [{ new_string: 'new' }, { new_string: '' }] },
      },
    ],
  },
  { role: 'user', content: 'next' },
  { role: 'assistant', content: '', blocks: [] },
]
const diff =
  '<<<<<<< SEARCH\n:start_line:12\n-------\nold\n=======\nnew\n>>>>>>> REPLACE\n------- SEARCH\n=======\ncreate\n+++++++ REPLACE'
const patch =
  '*** Begin Patch\n*** Add File: src/x\n+one\n+two\n*** Update File: src/y\n-old\n+new\n*** End Patch'
const tool = (diff) => JSON.stringify({ tool: 'appliedDiff', path: 'x', diff })
const cline = [
  { say: 'task', text: 'Task' },
  { say: 'text', text: 'ignored', partial: true },
  { ask: 'followup', text: JSON.stringify({ question: 'Question?' }) },
  { say: 'user_feedback', text: 'ok' },
  { ask: 'tool', text: tool(diff) },
  { say: 'tool', text: tool(diff) },
  { say: 'tool', text: tool(patch) },
  { say: 'tool', text: tool('unknown') },
  { say: 'text', text: 'Done' },
  { say: 'completion_result', text: 'Done' },
].map((m, i) => ({ ts: 100000 + i, type: m.ask ? 'ask' : 'say', ...m }))
const texts = [
  '',
  'random',
  '{',
  '[]',
  '[null]',
  cursor,
  cursor.replace(' (2.1)', ''),
  '# User\nhello\n### Assistant:\nX',
  '**Human:** Hello\n**Assistant**: reply',
  'You: example\nAI: first\nAI: second\n---',
  'User: this\n~~~text\nAssistant: example\n~~~',
  'User: this\n~~~text\nAssistant: example\n~~~\nModel: actual',
  '## User\nhi\nAssistant: reply',
  ...[
    conversation,
    { messages: conversation, createdAt: 'date', projectId: 1 },
    { messages: [...conversation, { role: 'assistant', model: 'm2', content: 'ok' }] },
    [{ role: 'user', content: 'no markers' }],
    cline,
    cline.slice(1).map((m, i) => (i === 0 ? { ...m, partial: false } : m)),
  ].map((x) => JSON.stringify(x)),
]
const output = {}
for (const key of ['cursor', 'molecule-ide', 'markdown-chat', 'cline']) {
  const { provider: p } = await import('@molecule/api-agent-transcript-' + key)
  output[key] = {
    format: p.format,
    label: p.label,
    rows: texts.map((text, i) => {
      const input = { text, ...(i % 2 ? { fileName: 'chat.md' } : {}) }
      const detect = p.detect(input)
      try {
        return { input, detect, session: p.read(input) }
      } catch (e) {
        return { input, detect, error: e.message }
      }
    }),
  }
}
console.log(JSON.stringify(output))
