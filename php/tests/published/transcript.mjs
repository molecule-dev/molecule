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
  JSON.stringify([
    { role: 'user', parts: [{ text: '/command' }] },
    { role: 'model', parts: [{ text: 'skipped' }] },
    { role: 'user', parts: [{ text: 'question' }] },
    {
      role: 'model',
      parts: [
        { text: 'thought', thought: true },
        { text: 'answer' },
        { functionCall: { name: 'write_file', args: { file_path: 'x', content: 'hi' } } },
      ],
    },
  ]),
  JSON.stringify({
    sessionId: 's',
    projectHash: 'p',
    startTime: 'day',
    messages: [
      { type: 'user', displayContent: 'test' },
      {
        type: 'gemini',
        model: 'test',
        content: 'response',
        toolCalls: [
          { name: 'replace', status: 'success', args: { file_path: 'x', new_string: 'ok' } },
        ],
      },
    ],
  }),
  [
    { sessionId: 's', projectHash: 'p' },
    { $set: { startTime: 'day', messages: [{ id: 'm1', type: 'user', content: 'start' }] } },
    { id: 'm2', type: 'gemini', content: 'skip' },
    { $rewindTo: 'm2' },
    { id: 'm3', type: 'gemini', content: 'again' },
  ]
    .map((x) => JSON.stringify(x))
    .join('\n'),
  ...[true, false].map((tree) => {
    const rows = [{ type: 'session', id: 's', cwd: '/app', version: 3, timestamp: '2026-01-03' }]
    const messages = [
      { role: 'user', timestamp: 100, content: 'start' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Hi' },
          {
            type: 'toolCall',
            id: 't',
            name: 'edit',
            arguments: { path: 'a', edits: '[{"newText":"ok"}]' },
          },
          { type: 'toolCall', id: 'f', name: 'write', arguments: { path: 'b', content: 'failed' } },
        ],
        model: 'sample',
      },
      { role: 'toolResult', toolCallId: 't', isError: false },
    ]
    messages.forEach((message, i) =>
      rows.push(
        tree
          ? { id: 'm' + i, parentId: i ? 'm' + (i - 1) : null, type: 'message', message }
          : { type: 'message_end', message },
      ),
    )
    if (tree)
      rows.splice(2, 0, {
        id: 'branch',
        type: 'message',
        parentId: 'm0',
        message: { role: 'assistant', content: 'discard' },
      })
    return rows.map((x) => JSON.stringify(x)).join('\n')
  }),
  JSON.stringify({ type: 'session', id: 's', cwd: '/app', version: 4 }),
  JSON.stringify([
    { ts: 1, type: 'say', say: 'task', text: 'Hi' },
    { ts: 2, type: 'say', say: 'text', text: 'yes' },
    { ts: 3, type: 'ask', ask: 'followup', text: JSON.stringify({ question: 'more?' }) },
    ...['ask', 'say'].map((type) => ({
      type,
      ts: 4,
      [type]: 'tool',
      text: JSON.stringify({
        tool: 'appliedDiff',
        path: 'x',
        diff: '<<<<<<< SEARCH\nold\n=======\nnew\n>>>>>>> REPLACE',
      }),
    })),
    { ts: 5, type: 'say', say: 'user_feedback', text: 'again' },
    {
      ts: 6,
      type: 'say',
      say: 'tool',
      text: JSON.stringify({ path: 'b', tool: 'newFileCreated', content: 'hi' }),
    },
  ]),
  JSON.stringify([
    { ts: 0, type: 'say', say: 'text', text: 'Start' },
    { ts: 1, type: 'say', say: 'text', text: 'done' },
    { ts: 2, type: 'say', say: 'completion_result', text: 'done' },
  ]),
  'Claude Code v1.2.3\nfixture · plan\n❯ Hi\n  there\n\n● A response\n  continued\n\n  - list\n  - two\n● Write(file.txt)\n  1 first\n  2 second\n● Update(second.txt)\n  1 -gone\n  1 +new\n  … +3 lines\n✻ finished',
  '> question\n⏺ answer',
  [
    {
      type: 'user',
      sessionId: 'fixture',
      version: '1.0',
      timestamp: '2026-01-03',
      message: { content: 'question' },
    },
    {
      type: 'assistant',
      message: {
        model: 'sample',
        content: [
          { type: 'text', text: 'Hi' },
          {
            type: 'tool_use',
            name: 'Write',
            input: { file_path: 'example.txt', content: 'First' },
          },
        ],
      },
    },
    { type: 'user', message: { content: '<system-reminder>metadata' } },
    {
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            name: 'MultiEdit',
            input: { path: 'example.txt', edits: [{ new_string: 'a' }, { new_string: 'b' }] },
          },
        ],
      },
    },
    { type: 'user', isSidechain: true, message: { content: 'hidden' } },
  ]
    .map((x) => JSON.stringify(x))
    .join('\n'),
  JSON.stringify({
    responderUsername: 'Copilot',
    requests: [
      {
        message: { text: 'start' },
        timestamp: 1690000000100,
        modelId: 'sample',
        response: [
          { value: 'Look at ' },
          { kind: 'inlineReference', inlineReference: { uri: { path: '/test/app.ts' } } },
          {
            kind: 'textEditGroup',
            uri: { fsPath: 'app.ts' },
            edits: [[{ text: 'one' }, { text: 'two' }]],
          },
        ],
      },
      { message: 'more', isSystemInitiated: true, response: [{ value: 'done' }] },
      { message: 'skip', hiddenFromTranscript: true },
    ],
  }),
  JSON.stringify({
    responderUsername: 'Custom',
    requests: [{ message: 'question', response: null }],
  }),
  JSON.stringify({
    info: { id: 's', time: { created: 123 }, version: '2' },
    messages: [
      {
        info: { role: 'user', time: { created: 124 } },
        parts: [
          { type: 'text', text: 'Hi' },
          { type: 'text', text: 'ignored', synthetic: true },
        ],
      },
      {
        info: { role: 'assistant', modelID: 'example' },
        parts: [
          { type: 'text', text: 'ok' },
          {
            type: 'tool',
            tool: 'apply_patch',
            state: {
              status: 'completed',
              input: { patchText: '*** Begin Patch\n*** Add File: a\n+hello\n*** End Patch' },
            },
          },
        ],
      },
      {
        info: { role: 'assistant' },
        parts: [
          {
            type: 'tool',
            tool: 'write',
            state: { status: 'completed', input: { filePath: 'b', content: 'hi' } },
          },
        ],
      },
    ],
  }),
  JSON.stringify({ info: { id: 's', time: { created: 123 } }, messages: [] }),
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
