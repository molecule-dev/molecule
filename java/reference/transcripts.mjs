const inputs = [
  '',
  'garbage',
  '{',
  '[]',
  '{}',
  '[null]',
  'null',
  '[{"role":"user","content":"hi"}]',
  'User: one',
  'Assistant: two',
  '**User**\n### Assistant',
  '~~~\nUser: first\nAssistant: second\n~~~',
]
for (const user of ['me', 'yoU', 'USER', 'Human'])
  for (const helper of [
    'ai',
    'Assistant',
    'bot',
    'model',
    'agent',
    'claude',
    'ChatGPT',
    'gpt',
    'gemini',
    'Copilot',
    'Cursor',
  ]) {
    inputs.push(
      `Ignored\n## ${user}\n\nAsk\n## ${helper}:\nReply\n---`,
      `**${user}:** start\n**${user}**: finish\n**${helper}** OK\n\\\n~~~js\n**${user}** hidden\n~~~`,
      `${user}: first\r\n${helper}: result\r\n${helper}: next\r\n---`,
    )
  }
for (const version of ['', ' (1.0)', ' (test)', ' ()'])
  for (const nl of ['\n', '\r\n'])
    for (const answer of [
      '**Cursor**\nYes\n---',
      '**Cursor**',
      '**Cursor**\n---\n**User**\nNext',
      '**User**\nhey',
      'Cursor: reply',
    ]) {
      inputs.push(
        `# Title\n_Exported on 2025-01-01 from Cursor${version}_\n\n**User**  \nAsk\n---\n\n${answer}\n`.replaceAll(
          '\n',
          nl,
        ),
      )
    }
for (const model of [undefined, 'one'])
  for (const content of ['ok', '', null, '[elided 55 chars; the file is on disk]'])
    for (const hidden of [true, false]) {
      const messages = [
        { role: 'system', timestamp: 'start' },
        { role: 'user', content: ' ask ', hidden },
        { role: 'assistant', content: 'hello', model, timestamp: 'time' },
        { role: 'user', content: '[auto-continue] go' },
        {
          role: 'assistant',
          content,
          model: 'other',
          toolCalls: [
            { name: 'write_file', input: { path: 'one', content } },
            { name: 'edit_file', input: { path: 'two', new_string: 'single' } },
            {
              name: 'edit_file',
              input: {
                path: 'three',
                replacements: [{ new_string: 'a' }, { new_string: 3 }, { new_string: 'b' }],
              },
            },
          ],
        },
        { role: 'user', content: '[project-context]' },
        { role: 'assistant', content: 'done' },
        { role: 'user', content: 'next' },
        { role: 'assistant', content: '' },
      ]
      inputs.push(
        JSON.stringify(messages),
        JSON.stringify({ messages, createdAt: 'first', projectId: 3 }),
      )
    }
for (const projectId of [null, undefined, 'a'])
  for (const blocks of [null, undefined, []])
    inputs.push(JSON.stringify({ projectId, messages: [{ role: 'user', content: 'a', blocks }] }))
const start = '# aider chat started at 2025-01-02 03:04:05'
for (const reply of [
  'answer',
  'a.txt\n```txt\nhello\n```',
  '**src/a.txt:**\n```js\n<<<<<<< SEARCH\na\n=======\nb\n>>>>>>> REPLACE',
  'a.txt\n<<<<<<< SEARCH\n=======\ncreated\n>>>>>>> REPLACE',
  'missing\n<<<<<<< SEARCH\nbad',
])
  for (const ask of ['question', '/command', '<blank>'])
    for (const end of ['', `\n${start}\n> Model: two with diff  \n#### next  \nOK`]) {
      inputs.push(
        `preamble\n${start}\n> Main model: one with diff  \n#### ${ask}  \n${reply}\n> Applied edit to a.txt  \n> Applied edit to other  ${end}`,
      )
    }

for (const responderUsername of ['Chat', 'GitHub Copilot', 'copilot', undefined])
  for (const message of ['', { text: 'user' }, 'request', null])
    for (const hiddenFromTranscript of [false, true]) {
      const response = [
        { value: 'Hi ' },
        { kind: 'inlineReference', inlineReference: { uri: { fsPath: 'src/a.ts' } } },
        {
          kind: 'textEditGroup',
          uri: { path: 'one' },
          edits: [
            [{ text: 'hi' }, null],
            [{ text: 'end' }, {}],
          ],
        },
        { kind: 'markdown', value: 'ignored' },
        { value: '!' },
      ]
      inputs.push(
        JSON.stringify({
          responderUsername,
          requests: [
            { message, response, timestamp: 1000, modelId: 'first', hiddenFromTranscript },
            {
              message: 'again',
              response: [{ value: 'OK' }],
              isSystemInitiated: true,
              modelId: 'last',
            },
          ],
        }),
      )
    }
for (const id of ['s', undefined])
  for (const version of [null, '1.2'])
    for (const status of ['completed', 'pending', 'error'])
      for (const ignored of [false, true])
        for (const synthetic of [false, true]) {
          const info = { id, version, time: { created: 123 } }
          const tool = (tool, input) => ({ type: 'tool', tool, state: { status, input } })
          const parts = [
            { type: 'text', text: 'Hi', ignored },
            { type: 'text', text: 'second', synthetic },
            tool('write', { filePath: 'a', content: 'hi' }),
            tool('edit', { filePath: 'b', newString: 'modify' }),
            tool('apply_patch', {
              patchText:
                '*** Begin Patch\n*** Add File: c\n+hello\n+ok\n*** Update File: d\n-old\n+new\n*** End Patch',
            }),
          ]
          inputs.push(
            JSON.stringify({
              info,
              messages: [
                { info: { role: 'user', time: { created: 200 } }, parts },
                { info: { role: 'assistant', modelID: 'example' }, parts },
                { info: { role: 'assistant', modelID: 'second' }, parts },
              ],
            }),
          )
        }

for (const version of [undefined, 0, 1, 2, 3, 4])
  for (const tree of [true, false])
    for (const isError of [false, true])
      for (const edits of ['[]', 'bad', '[{"newText":"ok"}]', [{ newText: 'edit' }]]) {
        const messages = [
          { role: 'user', timestamp: 0, content: 'ask' },
          { role: 'assistant', content: 'ignored branch' },
          {
            role: 'assistant',
            model: 'test',
            content: [
              { type: 'text', text: 'Hi' },
              {
                type: 'toolCall',
                id: 'call',
                name: 'edit',
                arguments: { path: 'one', edits, oldText: 'a', newText: 'b' },
              },
              {
                type: 'toolCall',
                id: 'two',
                name: 'write',
                arguments: { path: 'two', content: 'OK' },
              },
            ],
          },
          { role: 'toolResult', toolCallId: 'call', isError },
          { role: 'assistant', content: 'Finished' },
        ]
        const records = messages.map((message, i) =>
          tree
            ? {
                message,
                type: 'message',
                id: String(i),
                parentId: i === 2 ? '0' : String(i - 1),
                timestamp: 'ts' + i,
              }
            : { message, type: 'message_end' },
        )
        inputs.push(
          [
            { type: 'session', id: 'session', cwd: '/app', version, timestamp: 'start' },
            ...records,
            { type: 'tool_execution_end', toolCallId: 'two', isError: false },
          ]
            .map((r) => JSON.stringify(r))
            .join('\r\n') + '\n{',
        )
      }
for (const say of ['task', 'text', 'other'])
  for (const partial of [true, false])
    for (const tool of ['editedExistingFile', 'appliedDiff', 'newFileCreated', 'invalid'])
      for (const diff of [
        undefined,
        '<<<<<<< SEARCH\n:start_line:4\n-------\n=======\nnew\n>>>>>>> REPLACE',
        '------- SEARCH\na\n=======\nb\n+++++++ REPLACE',
        '*** Begin Patch\n*** Update File: x\n+yes\n*** End Patch',
      ]) {
        const text = JSON.stringify({
          tool,
          path: 'x',
          diff,
          content: tool === 'newFileCreated' ? 'create' : undefined,
        })
        inputs.push(
          JSON.stringify([
            { ts: 1, type: 'say', say, text: 'ask' },
            { ts: 2, type: 'say', say: 'text', text: 'Hi', partial },
            { ts: 3, type: 'ask', ask: 'tool', text },
            { ts: 4, type: 'say', say: 'tool', text },
            { ts: 5, type: 'ask', ask: 'followup', text: '{"question":"next?"}' },
            { ts: 6, type: 'say', say: 'user_feedback', text: 'Go on' },
            { ts: 7, type: 'ask', ask: 'completion_result', text: 'done' },
            { ts: 8, type: 'say', say: 'completion_result', text: 'done' },
          ]),
        )
      }

for (const content of ['hi', '<system>ignore</system>', ' ', 'some words'])
  for (const kind of ['custom_tool_call', 'function_call', 'ignored'])
    for (const quoted of [true, false]) {
      const patch =
        '*** Begin Patch\n*** Update File: a\n*** Move to: b\n-old\n+update\n*** Add File: c\n+new\n*** End Patch'
      const items = [
        { type: 'session_meta', timestamp: 'start', payload: { cli_version: '1.2' } },
        { type: 'turn_context', payload: { model: 'test' } },
        {
          type: 'response_item',
          timestamp: 'time',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: content }],
          },
        },
        {
          type: 'response_item',
          payload: { type: kind, input: quoted ? JSON.stringify({ input: patch }) : patch },
        },
        {
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Done' }],
          },
        },
      ]
      inputs.push('\n' + items.map((v) => JSON.stringify(v)).join('\n') + '\n{')
      inputs.push(
        '# Codex conversation\n\n## User\n' +
          content +
          '\n## Activity\n    Add: file\n    abc\n    Update {n}: other\n    ---\n    +++\n    +new\n    Delete: a\n## Assistant\nDone\n## Assistant\n extra\n',
      )
    }

for (const content of ['ask', '/cmd', '?why', '<hook_context>', ''])
  for (const status of ['success', 'failure'])
    for (const rewind of ['no', 'a', undefined]) {
      const meta = { sessionId: 's', projectHash: 'hash', startTime: 'start' }
      const call = { name: 'write_file', args: { file_path: 'x', content: 'hi' }, status }
      const edit = { name: 'replace', args: { file_path: 'y', new_string: 'next' }, status }
      const parts = [
        'a',
        { text: 'hidden', thought: true },
        { text: 'b' },
        { functionCall: call },
        { functionCall: edit },
      ]
      const messages = [
        { type: 'user', id: 'u', content },
        { type: 'gemini', id: 'a', content: parts, toolCalls: [call, edit] },
        { id: 'b', type: 'gemini', content: 'again', model: 'test' },
      ]
      inputs.push(
        JSON.stringify({ ...meta, messages }),
        [meta, ...messages, { $rewindTo: rewind }].map((m) => JSON.stringify(m)).join('\n'),
        [meta, { $set: { messages, startTime: 'updated' } }, 'bad']
          .map((m) => JSON.stringify(m))
          .join('\n'),
      )
      const history = [
        { role: 'user', parts: [{ text: content }] },
        { role: 'model', parts: [{ text: 'checking' }] },
        { role: 'model', parts },
      ]
      inputs.push(JSON.stringify(history), JSON.stringify({ history }))
    }

for (const content of ['Hello', '<system-reminder>ignore</system-reminder>', '', 'two'])
  for (const isMeta of [true, false])
    for (const name of ['Write', 'Edit', 'MultiEdit', 'Other']) {
      const messages = [
        { type: 'user', timestamp: 'start', version: '1.2', uuid: '1', message: { content } },
        {
          type: 'assistant',
          isMeta,
          message: {
            model: 'offline',
            content: [
              { type: 'text', text: 'Hi' },
              {
                type: 'tool_use',
                name,
                input: {
                  path: 'one',
                  content: 'next',
                  new_string: 'edit',
                  edits: [{ new_string: 'multi' }, { new_string: 'second' }],
                },
              },
            ],
          },
        },
        { type: 'assistant', isSidechain: true, message: { content: 'skip' } },
        { type: 'assistant', message: { model: '<synthetic>', content: 'OK' } },
      ]
      inputs.push(messages.map((x) => JSON.stringify(x)).join('\n') + '\n{')
      inputs.push(
        'Claude Code v2.0\nExample · export\n❯ ' +
          content +
          '\n  continuation\n\n● ' +
          name +
          '(test.js)\n  ⎿ result\n   1 +line\n    continuation\n   2 -removed\n' +
          (isMeta ? '… +8 lines\n' : '') +
          '⏺ Result\n  wrapped\n\n  - one\n    two\n  - three\n✻ end',
      )
    }

const outputs = {}
for (const format of [
  'cursor',
  'molecule-ide',
  'markdown-chat',
  'aider',
  'opencode',
  'pi',
  'cline',
  'codex',
  'gemini-cli',
  'claude-code',
  'autodetect',
  'copilot-chat',
]) {
  const { provider } = await import('@molecule/api-agent-transcript-' + format)
  const rows = inputs.map((text, i) => {
    const input = { text, fileName: i % 2 ? 'session.md' : undefined }
    const detect = provider.detect(input)
    try {
      return { detect, session: provider.read(input) }
    } catch (e) {
      return { detect, error: e.message }
    }
  })
  outputs[format] = { format: provider.format, label: provider.label, rows }
}
console.log(JSON.stringify({ inputs, outputs }))
