import { bond, unbond } from '@molecule/api-bond'
import {
  buildTools,
  classifyRunFailure,
  commandRunsNoTests,
  commandStepView,
  commandWithPlan,
  createCommandPlan,
  diagnosisTraceCommand,
  diffLineCount,
  failureTraceNote,
  guardToolExecute,
  logicalCommandText,
  normalizeToolInput,
} from '@molecule/api-ai-tools'
import { AgentRunError, provider as llm } from '@molecule/api-ai-agents-llm'
import { createProvider as createClaude } from '@molecule/api-agent-runtime-claude-code'
import {
  createProvider as createPi,
  DEFAULT_MODEL_MAP,
  PI_PROVIDERS,
  resolvePiModel,
  summarizePiEvents,
} from '@molecule/api-agent-runtime-pi'

async function failure(operation, project) {
  try {
    await operation()
  } catch (error) {
    return project(error)
  }
  throw new Error('Expected the published operation to reject')
}

async function tools() {
  const schema = {
    name: 'read_label',
    parameters: {
      type: 'object',
      properties: { file_path: { type: 'string' }, content: { type: 'string' } },
      required: ['file_path', 'content'],
    },
  }
  const guarded = guardToolExecute(schema, ({ file_path, content }) => [file_path.trim(), content])
  const plan = createCommandPlan([
    { id: 'list', command: 'npx vitest list' },
    { id: 'run', command: 'npx vitest run' },
  ])
  const command = commandWithPlan('sh fixture.sh', plan)
  const { stepKey, ...active } = commandStepView(
    command,
    [
      plan.steps[0].startMarker,
      'listed',
      plan.steps[0].endMarker,
      plan.steps[1].startMarker,
      'running',
    ].join('\n'),
  )
  return {
    normalized: normalizeToolInput(schema, { filePath: 24, content: '' }),
    guarded: await guarded({ file_path: 'fixture.txt', content: false }),
    missing: await guarded({ content: '' }),
    diff: diffLineCount(['a', 'b', 'c', 'a'], ['a', 'c', 'd', 'a', 'e']),
    failure: classifyRunFailure('curl: (7) Failed to connect to localhost port 4000'),
    informational: ['npx vitest list', 'npx vitest run', 'npx playwright test --list'].map(
      commandRunsNoTests,
    ),
    command: logicalCommandText(command),
    active: { ...active, matchesMarker: stepKey === plan.steps[1].startMarker },
    fileTools: await fileTools(),
    trace: await traceDiagnostics(),
  }
}

async function fileTools() {
  let content = 'Old title\n'
  const tools = buildTools(
    {
      projectRoot: '/workspace',
      readFile: async () => content,
      writeFile: async (_path, replacement) => {
        content = replacement
      },
      run: async (command) => ({
        stdout: command.startsWith('{ grep') ? '/workspace/README.md:1:New title\n' : 'ok\n',
        stderr: '',
        exitCode: 0,
      }),
    },
    { include: ['edit_file', 'read_file', 'search_files', 'exec_command'] },
  )
  const run = (name, input) => tools.find((tool) => tool.name === name).execute(input)
  const edit = await run('edit_file', {
    path: 'README.md',
    old_string: 'Old title',
    new_string: 'New title',
  })
  return {
    edit,
    file: await run('read_file', { path: 'README.md' }),
    search: await run('search_files', { path: '.', pattern: 'New title' }),
    exec: await run('exec_command', { command: 'printf ok' }),
  }
}

async function traceDiagnostics() {
  const command =
    'BASE_URL=https://demo.example.test npx playwright test --retries=0 --config settings/config.ts | tail -5'
  const files = {
    '/workspace/settings/config.ts': "import base from './base.js'; export default { ...base };",
    '/workspace/settings/base.ts': "export default { use: { trace: 'on-first-retry' } };",
  }
  const readFile = async (path) => {
    if (!(path in files)) throw new Error('fixture file absent')
    return files[path]
  }
  const item = {
    spec: 'example.spec.ts',
    test: 'matches one element',
    countMismatch: {
      locator: 'getByText("Title")',
      received: 2,
      expected: 1,
      unreadable: 'unsupported-selector',
    },
    requests: [],
    console: [],
    actions: [],
    otherContexts: [],
  }
  return {
    rewritten: await diagnosisTraceCommand({ command, cwd: '/workspace', readFile }),
    note: failureTraceNote([item], 'demo.example.test'),
  }
}

async function agentRun(fail) {
  const requests = []
  const events = []
  const usage = (inputTokens, outputTokens) => ({ inputTokens, outputTokens })
  bond('ai', {
    async *chat(req) {
      requests.push({
        messages: structuredClone(req.messages),
        stream: req.stream,
        thinking: req.thinking,
      })
      if (requests.length === 1) {
        yield { type: 'thinking', content: 'Use arithmetic' }
        yield { type: 'text', content: 'Adding' }
        yield { type: 'tool_use', id: 'call-1', name: 'add', input: { n: 2 } }
        yield { type: 'done', usage: usage(3, 4) }
      } else if (fail) {
        yield { type: 'usage', usage: usage(5, 6) }
        yield { type: 'error', message: 'fixture unavailable' }
      } else {
        yield { type: 'text', content: 'The result is ' }
        yield { type: 'text', content: '3.' }
        yield { type: 'done', usage: usage(5, 6) }
      }
    },
  })
  const run = () =>
    llm.run({
      task: 'Add one',
      tools: [{ name: 'add', execute: ({ n }) => ({ sum: n + 1 }) }],
      thinking: { budgetTokens: 32 },
      onEvent: (event) => events.push(event.type),
    })
  try {
    const result = fail
      ? await failure(run, (err) => ({
          typed: err instanceof AgentRunError,
          message: err.message,
          usage: err.usage,
          steps: err.steps,
        }))
      : await run()
    return { result, events, requests }
  } finally {
    unbond('ai')
  }
}

const secret = ['fixture', 'secret', '123'].join('-')
const patch =
  'diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-Old\n+New\n'
const piEvents =
  [
    { type: 'session' },
    { type: 'tool_execution_start', toolName: 'read', args: { path: 'README.md' } },
    {
      type: 'message_end',
      message: {
        role: 'assistant',
        provider: 'openai',
        model: 'fixture',
        stopReason: 'stop',
        usage: { input: 5, output: 7, cacheRead: 2, cacheWrite: 1 },
        content: [{ type: 'text', text: `Finished ${secret}` }],
      },
    },
    { type: 'agent_settled' },
  ]
    .map((event) => JSON.stringify(event))
    .join('\r\n') + '\r\nfixture debug\n'
const claudeOutput = JSON.stringify({
  result: `Finished ${secret}`,
  usage: {
    input_tokens: 5,
    output_tokens: 7,
    cache_read_input_tokens: 2,
    cache_creation_input_tokens: 1,
  },
})

async function runtime(
  driver,
  cliOutput,
  env,
  { open = false, repoUrl = 'https://github.com/demo/example' } = {},
) {
  const calls = []
  const log = []
  bond('code-sandbox', {
    async create({ projectId, ...options }) {
      calls.push(['create', projectId.startsWith('agent-run-'), options])
      return {
        id: 'sandbox-fixture',
        async applyNetwork(hosts) {
          calls.push(['network', hosts])
        },
        async writeFile(path, content) {
          calls.push(['write', path, content])
        },
        async exec(command, options = {}) {
          const target = command.match(/fetch\('https:\/\/([^/]+)\//)?.[1]
          if (target) {
            calls.push(['probe', target])
            return { exitCode: target === 'example.com' && !open ? 1 : 0 }
          }
          if (command.includes(' | ')) {
            calls.push(['cli', command, Object.keys(options.env).sort()])
            return { exitCode: 0, stdout: cliOutput, stderr: '' }
          }
          calls.push(['exec', command])
          return {
            exitCode: 0,
            stdout: command.includes('git diff') ? `README.md | 2\n${patch}` : '',
            stderr: '',
          }
        },
      }
    },
    async destroy(id) {
      calls.push(['destroy', id])
    },
  })
  try {
    const { computeMs, ...artifact } = await driver.run(
      {
        repoUrl,
        instructions: 'Update the README title',
        allowedHosts: ['docs.example.test'],
      },
      { env, onLog: (line) => log.push(line) },
    )
    return { artifact, calls, log }
  } finally {
    unbond('code-sandbox')
  }
}

const claude = createClaude({ defaultModel: 'fixture' })
const pi = createPi({ defaultModel: 'openai/fixture' })
const claudeEnv = { ANTHROPIC_API_KEY: secret, UNUSED_KEY: 'never-forward-this' }
const piEnv = { OPENAI_API_KEY: secret, UNUSED_KEY: 'never-forward-this' }
console.log(
  JSON.stringify({
    tools: await tools(),
    llm: { success: await agentRun(false), failure: await agentRun(true) },
    claude: {
      success: await runtime(claude, claudeOutput, claudeEnv),
      open: await runtime(claude, claudeOutput, claudeEnv, { open: true }),
      invalid: await runtime(claude, claudeOutput, claudeEnv, {
        repoUrl: 'http://example.test/repo',
      }),
    },
    pi: {
      events: summarizePiEvents(piEvents),
      model: resolvePiModel('openai/fixture', DEFAULT_MODEL_MAP, PI_PROVIDERS),
      success: await runtime(pi, piEvents, piEnv),
      missingKey: await runtime(pi, piEvents, {}),
    },
  }),
)
