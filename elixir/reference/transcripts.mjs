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
const answer = { type: 'text', text: 'Hi' }
const copilot = {
  responderUsername: 'copilot',
  requests: [
    {
      message: { text: 'start' },
      timestamp: 1000,
      modelId: 'm',
      response: [
        { value: 'See ' },
        { kind: 'inlineReference', inlineReference: { uri: { fsPath: '/folder/x' } } },
        {
          kind: 'textEditGroup',
          uri: { path: 'path' },
          edits: [[{ text: 'first' }, { text: '' }], [{ text: 'second' }]],
        },
      ],
    },
    { message: 'hidden', hiddenFromTranscript: true },
    { message: 'automatic', isSystemInitiated: true, response: [{ value: 'Done' }] },
  ],
}
const oc = {
  info: { id: 's', version: '1.2', time: { created: 1234 } },
  messages: [
    { info: { role: 'user' }, parts: [answer, { type: 'text', synthetic: true, text: 'skip' }] },
    {
      info: { role: 'assistant', modelID: 'm1' },
      parts: [
        answer,
        {
          type: 'tool',
          tool: 'apply_patch',
          state: { status: 'completed', input: { patchText: patch } },
        },
        {
          type: 'tool',
          tool: 'edit',
          state: { status: 'completed', input: { filePath: 'a', newString: 'x' } },
        },
      ],
    },
  ],
}
const header = { sessionId: 's', projectHash: 'p', startTime: 'date' }
const write = { name: 'write_file', args: { file_path: 'x', content: 'foo' } }
const history = [
  { role: 'user', parts: ['/init'] },
  { role: 'model', parts: [answer] },
  { role: 'user', parts: ['start'] },
  { role: 'model', parts: [answer, { functionCall: write }] },
]
const messages = [
  { type: 'user', content: 'a', displayContent: 'b', id: 'u' },
  {
    type: 'gemini',
    model: 'm1',
    id: 'a',
    content: [{ thought: true, text: 'omit' }, answer],
    toolCalls: [{ ...write, status: 'success' }],
  },
]
texts.push(
  ...[
    copilot,
    { ...copilot, responderUsername: 'other' },
    oc,
    { ...oc, messages: [] },
    history,
    { history },
    { ...header, messages },
  ].map((x) => JSON.stringify(x)),
  [header, ...messages, { $rewindTo: 'a' }, messages[1], { $set: { startTime: 'updated' } }]
    .map((x) => JSON.stringify(x))
    .join('\n'),
)
const pi = { type: 'session', id: 's', cwd: '/project', version: 3, timestamp: 'date' }
const piRows = [
  { role: 'user', timestamp: 1000, content: 'hello' },
  {
    role: 'assistant',
    content: [
      answer,
      {
        type: 'toolCall',
        id: 't',
        name: 'edit',
        arguments: { path: 'x', edits: '[{"newText":"changed"}]' },
      },
      { type: 'toolCall', id: 'failed', name: 'write', arguments: { path: 'y', content: 'no' } },
    ],
    model: 'm',
  },
  { role: 'toolResult', toolCallId: 't' },
]
texts.push(
  ...[
    [
      pi,
      ...piRows.map((message, i) => ({
        type: 'message',
        id: String(i),
        parentId: String(i - 1),
        message,
      })),
    ],
    [pi, ...piRows.map((message) => ({ type: 'message_end', message }))],
    [{ ...pi, version: 4 }],
  ].map((rows) => rows.map((x) => JSON.stringify(x)).join('\n')),
)
const codex = [
  { type: 'session_meta', payload: { cli_version: '1', timestamp: 'date' } },
  { type: 'turn_context', payload: { model: 'm' } },
  ...[
    {
      type: 'message',
      role: 'user',
      content: [
        { type: 'input_text', text: '<environment>data</environment>' },
        { type: 'input_text', text: 'real message' },
      ],
    },
    { type: 'function_call', arguments: JSON.stringify({ cmd: patch }) },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] },
  ].map((payload) => ({ type: 'response_item', payload })),
]
texts.push(
  codex.map((x) => JSON.stringify(x)).join('\n'),
  '# Codex conversation\n## User\nhello\n## Activity\n    Add: a\n    body\n    Update {2}: x\n    +line\n## Assistant\nreply',
)

const aider =
  '# aider chat started at 2025-03-01 09:00:00\n> Model: m1 with edits  \n#### hello  \nx.txt\n<<<<<<< SEARCH\nold\n=======\nnew\n>>>>>>> REPLACE\n> Applied edit to x.txt  '
const historyRows = [
  { type: 'user', sessionId: 's', version: '1', timestamp: 'ts', message: { content: 'hi' } },
  { type: 'user', isMeta: true, message: { content: 'internal' } },
  {
    type: 'assistant',
    message: {
      model: 'fixture',
      content: [
        answer,
        {
          type: 'tool_use',
          name: 'MultiEdit',
          input: { file_path: 'x', edits: [{ new_string: 'hi' }, { new_string: 'bye' }] },
        },
      ],
    },
  },
  { type: 'user', message: { content: '<system-reminder>skip' } },
  { type: 'assistant', message: { content: 'done' } },
]
texts.push(
  aider,
  aider + '\n#### next  \ncontents\n> Applied edit to y.txt  ',
  historyRows.map((x) => JSON.stringify(x)).join('\n'),
  'Claude Code v1.2\nFixture · session\n❯ hello\n  there\n● response\n  - list\n  - list 2\n● Write(file.txt)\n  1 hello\n  2 world\n✻ finished',
  '> text\n⏺ Update(file.txt)\n  1 -old\n  1 +new\n  … +3 lines',
)
const output = {}
for (const key of [
  'cursor',
  'molecule-ide',
  'markdown-chat',
  'cline',
  'copilot-chat',
  'gemini-cli',
  'opencode',
  'pi',
  'codex',
  'aider',
  'claude-code',
  'autodetect',
]) {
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
