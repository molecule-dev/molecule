import {
  createProvider as createClaudeCode,
  RUNTIME_ALLOWED_HOSTS as CLAUDE_HOSTS,
} from '@molecule/api-agent-runtime-claude-code'
import {
  createProvider as createPi,
  DEFAULT_MODEL_MAP,
  PI_PROVIDERS,
  resolvePiModel,
  RUNTIME_ALLOWED_HOSTS as PI_HOSTS,
  splitJsonlRecords,
  summarizePiEvents,
} from '@molecule/api-agent-runtime-pi'
import {
  addedRedactionMask,
  buildAgentPrompt,
  createDeferredToolCatalog,
  diffLineCount,
  guardToolExecute,
  missingParamError,
  normalizeToolInput,
  redactSecrets,
  redactSecretsInCode,
  shellQuote,
  stripControlChars,
  ToolInputError,
} from '@molecule/api-ai-tools'
import { setProvider as setSandboxProvider } from '@molecule/api-code-sandbox'

const schema = {
  name: 'exec_command',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string' },
      cwd: { type: 'string' },
      old_path: { type: 'string' },
      path: { type: 'string' },
    },
    required: ['command'],
  },
}

const norm1 = normalizeToolInput(schema, {
  cmd: 'echo hi',
  dir: '/app',
  oldPath: 'a.ts',
  timeout: 10,
})
const norm2 = normalizeToolInput(schema, { command: 42 })
const norm3 = normalizeToolInput(schema, { cwd: '/tmp' })
const missingErr = missingParamError(schema, norm3.input, norm3.missing)

const guardedMissing = await guardToolExecute(schema, async () => {
  throw new Error('boom')
})({ cwd: '/tmp' })
const guardedInputErr = await guardToolExecute(schema, async () => {
  throw new ToolInputError('Path escapes project root.')
})({ command: 'ls' })
const guardedSecretErr = await guardToolExecute(schema, async () => {
  throw new Error('DATABASE_URL=postgres://user:topsecret123@db/app')
})({ command: 'ls' })

const diffs = [
  diffLineCount(['a', 'b', 'c'], ['a', 'x', 'c']),
  diffLineCount(['a', 'b'], ['a', 'b', 'c', 'd']),
  diffLineCount(['1', '2', '3'], ['3', '2', '1']),
  diffLineCount([], ['hello']),
]

const redaction = {
  env: redactSecrets(
    'DATABASE_URL=postgres://u:p@h/d\nauthor=luke\nAUTH_TOKEN=abc123456\nauth={authClient}\n{"password": "", "apiKey": "sk-live-999999", "jsonwebtoken": "9.0.2", "mode": "current-password"}',
  ),
  code: redactSecretsInCode("export SECRET_KEY=xyz123\nconst apiKeys = 'API keys'\nconst x = 1"),
  masks: [
    addedRedactionMask("KEY='[REDACTED]'", 'KEY=abc'),
    addedRedactionMask("KEY='[REDACTED]'", "KEY='[REDACTED]'"),
    addedRedactionMask('prose [REDACTED] here', ''),
  ],
  quoted: shellQuote("it's a $test"),
  stripped: stripControlChars('a\x00b\tc\nd\x1fe'),
}

const allTools = [
  {
    name: 'read_file',
    description: 'Read a file. More details.',
    parameters: { type: 'object' },
    execute: async () => ({ ok: true }),
  },
  {
    name: 'git_push',
    description: 'Push branch to remote.\nSecond line.',
    parameters: { type: 'object' },
    execute: async () => ({ ok: true }),
  },
  {
    name: 'deploy_app',
    description: 'Deploy application.',
    parameters: { type: 'object' },
    execute: async () => ({ ok: true }),
  },
]
let persisted = []
const catalog = createDeferredToolCatalog({
  available: () => allTools,
  initialNames: new Set(['read_file']),
  onLoad: (names) => {
    persisted = names
  },
})
const initialSelected = catalog.select().map((t) => t.name)
const loaderDesc = catalog.loader.description
const loadBad = await catalog.loader.execute({ names: [] })
const loadDenied = await catalog.loader.execute({ names: ['unknown_tool'] })
const loadOk = await catalog.loader.execute({ names: ['git_push', 'git_push'] })
const afterSelected = catalog.select().map((t) => t.name)

const prompt = buildAgentPrompt({
  agentName: 'Synthase',
  projectRoot: '/workspace',
  tools: ['read_file', 'edit_file'],
  projectDocs: 'Follow strict types.',
  discoveredSkills: [
    { name: 'auth', description: 'Auth guide', path: '.agents/skills/auth/SKILL.md' },
  ],
  skills: ['Inline reference'],
  customSections: ['## Extra\nDetails'],
})

const piResolved = {
  mapped: resolvePiModel('deepseek-v4-pro', DEFAULT_MODEL_MAP, PI_PROVIDERS),
  explicit: resolvePiModel('openrouter/qwen/qwen3-coder', DEFAULT_MODEL_MAP, PI_PROVIDERS),
}
const piErrors = []
for (const bad of ['unmapped-model', 'unknownprov/foo']) {
  try {
    resolvePiModel(bad, DEFAULT_MODEL_MAP, PI_PROVIDERS)
  } catch (e) {
    piErrors.push(e.message)
  }
}

const jsonl =
  [
    JSON.stringify({ type: 'session', version: 3 }),
    'not-json-noise',
    JSON.stringify({
      type: 'tool_execution_start',
      toolName: 'bash',
      args: { command: 'npm test' },
    }),
    JSON.stringify({ type: 'tool_execution_end', toolName: 'bash', isError: true }),
    JSON.stringify({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, errorMessage: '429' }),
    JSON.stringify({ type: 'auto_retry_end', success: true }),
    JSON.stringify({
      type: 'compaction_end',
      reason: 'limit',
      result: { usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1 } },
    }),
    JSON.stringify({
      type: 'message_end',
      message: {
        role: 'assistant',
        provider: 'deepseek',
        model: 'deepseek-v4-pro',
        stopReason: 'stop',
        usage: { input: 100, output: 40, cacheRead: 20, cacheWrite: 5 },
        content: [
          { type: 'text', text: 'Line 1\u2028kept' },
          { type: 'text', text: 'Done.' },
        ],
      },
    }),
    JSON.stringify({ type: 'agent_settled' }),
  ].join('\r\n') + '\n'
const piRecords = splitJsonlRecords(jsonl)
const piSummary = summarizePiEvents(jsonl)

function makeSandbox(mode) {
  const events = []
  let destroyed = null
  const handle = {
    id: 'sbx-123',
    ...(mode === 'no-network'
      ? {}
      : {
          applyNetwork: async (hosts) => {
            events.push({ op: 'applyNetwork', hosts })
          },
        }),
    writeFile: async (path, content) => {
      events.push({ op: 'writeFile', path, content })
    },
    exec: async (cmd, opts) => {
      events.push({ op: 'exec', cmd, envKeys: opts?.env ? Object.keys(opts.env).sort() : [] })
      if (cmd.includes("fetch('https://example.com/')")) {
        return { stdout: '', stderr: '', exitCode: mode === 'canary-open' ? 0 : 1 }
      }
      if (cmd.includes("fetch('https://")) {
        return { stdout: '', stderr: '', exitCode: 0 }
      }
      if (cmd.includes('claude -p')) {
        return {
          stdout: JSON.stringify({
            is_error: false,
            result: 'Fixed using sk-ant-secret-token-value',
            modelUsage: {
              'claude-sonnet-5-5': {
                inputTokens: 120,
                outputTokens: 30,
                cacheReadInputTokens: 10,
                cacheCreationInputTokens: 5,
              },
            },
          }),
          stderr: '',
          exitCode: 0,
        }
      }
      if (cmd.includes('pi --mode json')) {
        return { stdout: jsonl, stderr: '', exitCode: 0 }
      }
      if (cmd.includes('git diff --cached')) {
        return {
          stdout: ' 1 file changed\ndiff --git a/a.txt b/a.txt\n+ok',
          stderr: '',
          exitCode: 0,
        }
      }
      return { stdout: '', stderr: '', exitCode: 0 }
    },
  }
  return {
    provider: {
      create: async (cfg) => {
        events.push({ op: 'create', labels: cfg.labels, env: cfg.env })
        return handle
      },
      destroy: async (id) => {
        destroyed = id
      },
    },
    events,
    getDestroyed: () => destroyed,
  }
}

const ghToken = 'ghp_' + 'a'.repeat(24)
const claudeOkSbx = makeSandbox('ok')
setSandboxProvider(claudeOkSbx.provider)
const claude = createClaudeCode()
const claudeOk = await claude.run(
  { repoUrl: 'https://github.com/acme/widgets', instructions: 'Fix bug', baseBranch: 'main' },
  {
    env: {
      ANTHROPIC_API_KEY: 'sk-ant-secret-token-value',
      GITHUB_TOKEN: ghToken,
      UNUSED_SECRET: 'must-not-pass',
    },
  },
)
const claudeBadUrl = await claude.run(
  { repoUrl: 'http://evil.test/repo', instructions: 'x' },
  { env: {} },
)
const claudeBadTok = await claude.run(
  { repoUrl: 'https://github.com/acme/widgets', instructions: 'x' },
  { env: { GITHUB_TOKEN: 'bad' } },
)
const claudeNoNetSbx = makeSandbox('no-network')
setSandboxProvider(claudeNoNetSbx.provider)
const claudeNoNet = await claude.run(
  { repoUrl: 'https://github.com/acme/widgets', instructions: 'x' },
  { env: { ANTHROPIC_API_KEY: 'sk-ant-secret-token-value' } },
)
const claudeCanarySbx = makeSandbox('canary-open')
setSandboxProvider(claudeCanarySbx.provider)
const claudeCanary = await claude.run(
  { repoUrl: 'https://github.com/acme/widgets', instructions: 'x' },
  { env: { ANTHROPIC_API_KEY: 'sk-ant-secret-token-value' } },
)

const piOkSbx = makeSandbox('ok')
setSandboxProvider(piOkSbx.provider)
const pi = createPi({ tools: ['read', 'bash'] })
const piOk = await pi.run(
  { repoUrl: 'https://github.com/acme/widgets', instructions: 'Fix bug', model: 'deepseek-v4-pro' },
  { env: { DEEPSEEK_API_KEY: 'ds-secret-key-999999', GITHUB_TOKEN: ghToken } },
)
const piMissingKey = await pi.run(
  { repoUrl: 'https://github.com/acme/widgets', instructions: 'Fix bug', model: 'deepseek-v4-pro' },
  { env: {} },
)

const normArtifact = (a) => ({
  exitStatus: a.exitStatus,
  patch: a.patch,
  logs: a.logs,
  usage: a.usage ?? null,
  sandboxId: a.sandboxId ?? null,
})

process.stdout.write(
  JSON.stringify({
    aiTools: {
      norm1,
      norm2,
      norm3,
      missingErr,
      guardedMissing,
      guardedInputErr,
      guardedSecretErr,
      diffs,
      redaction,
      catalog: {
        initialSelected,
        loaderDesc,
        loadBad,
        loadDenied,
        loadOk,
        afterSelected,
        persisted,
      },
      prompt,
    },
    claude: {
      hosts: [...CLAUDE_HOSTS],
      ok: normArtifact(claudeOk),
      okDestroyed: claudeOkSbx.getDestroyed(),
      agentEnvKeys: claudeOkSbx.events.find((e) => e.op === 'exec' && e.cmd.includes('claude -p'))
        ?.envKeys,
      badUrl: normArtifact(claudeBadUrl),
      badTok: normArtifact(claudeBadTok),
      noNet: normArtifact(claudeNoNet),
      noNetDestroyed: claudeNoNetSbx.getDestroyed(),
      canary: normArtifact(claudeCanary),
      canaryDestroyed: claudeCanarySbx.getDestroyed(),
    },
    pi: {
      hosts: [...PI_HOSTS],
      providers: PI_PROVIDERS,
      modelMapCount: Object.keys(DEFAULT_MODEL_MAP).length,
      resolved: piResolved,
      errors: piErrors,
      recordCount: piRecords.length,
      summary: piSummary,
      ok: normArtifact(piOk),
      okDestroyed: piOkSbx.getDestroyed(),
      agentEnvKeys: piOkSbx.events.find((e) => e.op === 'exec' && e.cmd.includes('pi --mode json'))
        ?.envKeys,
      missingKey: normArtifact(piMissingKey),
    },
  }),
)
