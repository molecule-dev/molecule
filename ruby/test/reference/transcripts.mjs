const user = { role: 'user', content: 'Write a poem', timestamp: '2026-01-02T03:04:05Z' }
const reply = {
  role: 'assistant',
  content: 'A poem.',
  model: 'sample',
  toolCalls: [
    { name: 'write_file', input: { path: 'one.txt', content: 'Hello' } },
    {
      name: 'edit_file',
      input: { path: 'one.txt', replacements: [{ new_string: 'Earth' }, { new_string: 'World' }] },
    },
    {
      name: 'write_file',
      input: { path: 'two.txt', content: '[elided 12 chars; the file is on disk]' },
    },
  ],
}
const messages = [
  user,
  reply,
  { role: 'user', content: '[auto-continue] go' },
  { role: 'user', content: 'private', hidden: true },
  { role: 'assistant', content: 'The end.' },
]
const inputs = {
  'markdown-chat': [
    '## User\r\nPrompt\r\n## Assistant\r\nAnswer\n---',
    '**You:** Hello\n**Bot**: Hello\n**AI** Hi',
    'Me: question\nAI: first\n~~~\nUser: example\n~~~\nAssistant: more',
    'User: one\n## Assistant\ntwo',
    'User: alone',
    '## Human\n## Model\nHello',
  ],
  cursor: [
    '# Export\n_Exported on today from Cursor (1.2)_\n\n**User**\nOne\n---\n**Cursor**\nAnswer\n---\n**Cursor**\nMore',
    '# Export\r_Exported on today from Cursor_\r**User**\rHello',
    '# Export\n**User**\nQuestion',
  ],
  'molecule-ide': [
    messages,
    { messages, projectId: 'one', createdAt: 'then' },
    {
      aiContext: {},
      messages: [user, { ...reply, toolCalls: undefined }, user, { ...reply, model: 'other' }],
    },
    [user],
    { messages: [] },
    [{ role: 'assistant', blocks: [] }],
  ],
}
const header = { sessionId: 's', projectHash: 'p', startTime: 'now' }
const log = [
  { id: 'one', type: 'user', displayContent: 'hello' },
  {
    id: 'two',
    type: 'gemini',
    model: 'test',
    content: [{ text: 'hidden', thought: true }, 'hello'],
    toolCalls: [
      { status: 'success', name: 'write_file', args: { file_path: 'x', content: 'foo' } },
    ],
  },
]
const checkpoint = [
  { role: 'user', parts: ['...'] },
  {
    role: 'model',
    parts: [
      { text: 'word' },
      { functionCall: { name: 'replace', args: { file_path: 'x', new_string: 'hello' } } },
    ],
  },
]
const jsonl = (rows) => rows.map((v) => JSON.stringify(v)).join('\n')
inputs['gemini-cli'] = [
  { ...header, messages: log },
  jsonl([header, ...log, { $rewindTo: 'two' }, { $set: { messages: log } }]),
  jsonl([header, ...log, { $rewindTo: 'two' }]),
  checkpoint,
  { history: checkpoint },
  [{ role: 'user', parts: ['/save'] }, checkpoint[1]],
  { messages: log },
  header,
]
const pi = { type: 'session', version: 3, id: 'abc', cwd: '/x', timestamp: 'then' }
const piAnswer = {
  role: 'assistant',
  model: 'test',
  content: [
    { type: 'text', text: 'Hi' },
    { type: 'toolCall', id: 'a', name: 'write', arguments: { path: 'one', content: 'file' } },
    {
      type: 'toolCall',
      id: 'b',
      name: 'edit',
      arguments: { path: 'x', edits: '[{"newText":"more"}]' },
    },
  ],
}
const piRows = [
  { id: 'one', type: 'message', message: user },
  { id: 'dead', type: 'message', message: user },
  { id: 'two', parentId: 'one', type: 'message', message: piAnswer },
  {
    id: 'three',
    parentId: 'two',
    type: 'message',
    message: { role: 'toolResult', toolCallId: 'a' },
  },
]
inputs.pi = [
  pi,
  { ...pi, version: 4 },
  { ...pi, cwd: null },
  jsonl([pi, ...piRows]),
  jsonl([pi, ...piRows, { type: 'tool_execution_end', toolCallId: 'b', isError: false }]) + '\n{',
  jsonl([
    pi,
    ...[
      { ...user, timestamp: 1000 },
      piAnswer,
      reply,
      { role: 'toolResult', toolCallId: 'a', isError: true },
    ].map((message) => ({ type: 'message_end', message })),
  ]),
  jsonl([pi, { ...piRows[0], parentId: 'one' }]),
]
const start = '# aider chat started at 2025-01-02 12:34:56'
const chat = [
  start,
  '> Main model: coder with diff  ',
  '#### make  ',
  '#### edits  ',
  'x.rb',
  '```ruby',
  '<<<<<<< SEARCH',
  'prev',
  '=======',
  'new',
  '>>>>>>> REPLACE',
  '```',
  '> Applied edit to src/x.rb  ',
  '> Applied edit to missing  ',
]
inputs.aider = [
  start,
  chat.join('\n'),
  [
    ...chat,
    start,
    '> Model: other with whole  ',
    '#### /clear  ',
    '',
    '#### test  ',
    'file',
    '```',
    'content',
    '```',
    '> Applied edit to file  ',
  ].join('\r\n'),
  chat.slice(0, -2).join('\n'),
  '# aider chat started at noon',
]
const request = {
  message: { text: '  Prompt  ' },
  timestamp: 12345,
  modelId: 'sample',
  response: [
    { value: 'See ' },
    { kind: 'inlineReference', inlineReference: { uri: { path: '/tmp/x' } } },
    {
      kind: 'textEditGroup',
      uri: { fsPath: 'x' },
      edits: [[{ text: 'first' }], [{ text: 'second' }]],
    },
  ],
}
const exported = {
  responderUsername: 'copilot',
  requests: [
    request,
    { ...request, hiddenFromTranscript: true },
    { ...request, isSystemInitiated: true },
  ],
}
inputs['copilot-chat'] = [
  exported,
  { ...exported, responderUsername: 'other' },
  {
    ...exported,
    requests: [request, { message: 'more', response: [{ value: 'answer' }], modelId: 'other' }],
  },
  { ...exported, requests: [{ message: 'no', response: 1 }] },
  { requests: [] },
]
const patchText =
  '*** Begin Patch\n*** Add File: a\n+hello\n*** Update File: b\n-prev\n+new\n*** Delete File: c\n*** End Patch'
const tool = (tool, input, status = 'completed') => ({
  type: 'tool',
  tool,
  state: { status, input },
})
const ocUser = {
  info: { role: 'user', time: { created: 120 } },
  parts: [
    { type: 'text', text: 'Hi' },
    { type: 'text', text: 'secret', synthetic: true },
  ],
}
const ocReply = {
  info: { role: 'assistant', modelID: 'abc' },
  parts: [
    tool('apply_patch', { patchText }),
    tool('write', { filePath: 'f', content: 'x' }),
    tool('edit', { filePath: 'f', newString: 'y' }),
    tool('write', { filePath: 'f', content: 'failed' }, 'failed'),
    { type: 'text', text: 'done' },
  ],
}
const oc = {
  info: { id: 's', version: '1', time: { created: 1 } },
  messages: [ocUser, ocReply, ocReply],
}
inputs.opencode = [
  oc,
  { ...oc, messages: [] },
  { ...oc, messages: [{ ...ocReply, parts: [] }] },
  { ...oc, messages: [user] },
  { info: { id: 's' }, messages: [] },
]
const output = {}
for (const [id, examples] of Object.entries(inputs)) {
  const { provider: p } = await import('@molecule/api-agent-transcript-' + id)
  const tests = []
  for (const data of [...examples, '', '{bad', 'unrecognized']) {
    const input = {
      text: typeof data === 'string' ? data : JSON.stringify(data),
      fileName: 'sample.txt',
    }
    const detected = p.detect(input)
    let result
    try {
      result = p.read(input)
    } catch (error) {
      result = error.message
    }
    tests.push([input, detected, result])
  }
  output[id] = { label: p.label, format: p.format, tests }
}
console.log(JSON.stringify(output))
