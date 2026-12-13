import { text as readStdin } from 'node:stream/consumers'
import * as aiTools from '@molecule/api-ai-tools'
import * as codeSandbox from '@molecule/api-code-sandbox'
import * as claudeCode from '@molecule/api-agent-runtime-claude-code'
import * as pi from '@molecule/api-agent-runtime-pi'

const input = JSON.parse(await readStdin(process.stdin))

const GH_TOKEN = `ghp_${'a'.repeat(36)}`
const ANTHROPIC_KEY = 'test-fake-anthropic-key'
const DEEPSEEK_KEY = 'test-fake-deepseek-key'

const ASKPASS_RE = /\/tmp\/\.mol-git-askpass-[0-9a-f]{32}/g
const PROJECT_ID_RE = /^agent-run-[0-9a-z]+$/

function normalizeCmd(cmd) {
  const stageMatch =
    /printf %s '([^']+)' \| base64 -d > (\/tmp\/\.mol-git-askpass-[0-9a-f]{32}) && chmod 700 \2/.exec(
      cmd,
    )
  if (stageMatch) {
    const decoded = Buffer.from(stageMatch[1], 'base64').toString('utf8')
    return {
      normalized: cmd.replace(ASKPASS_RE, '/tmp/.mol-git-askpass-<HEX32>'),
      decodedAskpass: decoded,
    }
  }
  return { normalized: cmd.replace(ASKPASS_RE, '/tmp/.mol-git-askpass-<HEX32>') }
}

function makeFakeSandbox({
  withNetwork = true,
  execResults = [],
  probeExit = null,
  execThrowOn = null,
} = {}) {
  const queue = [...execResults]
  const execs = []
  const written = []
  let appliedNetwork = null

  const base = {
    id: 'sbx-test-1',
    status: 'running',
    previewUrl: '',
    async exec(command, opts) {
      const info = normalizeCmd(command)
      execs.push({
        cmd: info.normalized,
        ...(info.decodedAskpass !== undefined ? { decodedAskpass: info.decodedAskpass } : {}),
        env: opts?.env ?? {},
        hasTimeout: typeof opts?.timeout === 'number' && opts.timeout > 0,
      })
      if (execThrowOn && command.includes(execThrowOn)) {
        throw new Error('Command timed out after 600000ms')
      }
      if (command.includes("fetch('https://")) {
        const host = /fetch\('https:\/\/([^/]+)\//.exec(command)[1]
        const code =
          probeExit && Object.prototype.hasOwnProperty.call(probeExit, host)
            ? probeExit[host]
            : host === 'example.com'
              ? 1
              : 0
        return { exitCode: code, stdout: '', stderr: '' }
      }
      return queue.shift() ?? { exitCode: 0, stdout: '', stderr: '' }
    },
    async writeFile(path, content) {
      written.push({ path, content })
    },
    async start() {},
    async stop() {},
    async sleep() {},
    async wake() {},
    async readFile() {
      return ''
    },
    async readDir() {
      return []
    },
    async deleteFile() {},
    getPreviewUrl() {
      return ''
    },
    onFileChange() {
      return () => {}
    },
  }
  if (withNetwork) {
    base.applyNetwork = async (allowOut) => {
      appliedNetwork = allowOut
    }
  }
  return {
    handle: base,
    snapshot: () => ({ appliedNetwork, execs, written }),
  }
}

function wireSandbox(fake) {
  const created = []
  const destroyed = []
  codeSandbox.setProvider({
    name: 'fake',
    async create(config) {
      created.push({
        projectIdValid: PROJECT_ID_RE.test(config.projectId),
        env: config.env ?? {},
        labels: config.labels ?? {},
      })
      return fake.handle
    },
    async get() {
      return null
    },
    async list() {
      return []
    },
    async destroy(id) {
      destroyed.push(id)
    },
  })
  return { created, destroyed }
}

function summarizeArtifact(artifact) {
  const out = {
    exitStatus: artifact.exitStatus,
    patch: artifact.patch,
    logs: artifact.logs,
    computeMsValid: typeof artifact.computeMs === 'number' && artifact.computeMs >= 0,
  }
  if (artifact.usage !== undefined) out.usage = artifact.usage
  if (artifact.sandboxId !== undefined) out.sandboxId = artifact.sandboxId
  return out
}

async function capture(fn) {
  try {
    return { value: await fn() }
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  }
}

function captureSync(fn) {
  try {
    return { value: fn() }
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  }
}

if (input.vendor === 'claude-code') {
  const spec = {
    repoUrl: 'https://github.com/acme/widgets',
    instructions: 'Fix the failing test.',
  }

  // 1. Secret redaction matrix from @molecule/api-ai-tools
  const redactionCases = input.redactionCases.map((sample) => ({
    sample,
    redacted: aiTools.redactSecrets(sample),
    redactedInCode: aiTools.redactSecretsInCode(sample),
  }))

  // 2. Missing sandbox provider (must throw BEFORE try/catch)
  const missingSandbox = await capture(() =>
    claudeCode
      .createProvider()
      .run(spec, { env: { GITHUB_TOKEN: GH_TOKEN, ANTHROPIC_API_KEY: ANTHROPIC_KEY } }),
  )

  // 3. Happy path with baseBranch, allowedHosts, modelUsage, broker env + arbitrary key, throwing onLog
  const happyFake = makeFakeSandbox({
    execResults: [
      { exitCode: 0, stdout: '', stderr: '' }, // askpass stage
      { exitCode: 0, stdout: '', stderr: '' }, // clone
      { exitCode: 0, stdout: '', stderr: '' }, // fetch + checkout
      { exitCode: 0, stdout: '', stderr: '' }, // askpass cleanup
      { exitCode: 0, stdout: '', stderr: '' }, // npm install
      {
        exitCode: 0,
        stdout:
          'progress...\n' +
          JSON.stringify({
            result: `All fixed! leak=${ANTHROPIC_KEY} API_KEY=should-mask`,
            modelUsage: {
              'claude-opus-5-5': {
                inputTokens: 120,
                outputTokens: 45,
                cacheReadInputTokens: 30,
                cacheCreationInputTokens: 15,
              },
            },
          }),
        stderr: '',
      },
      {
        exitCode: 0,
        stdout: ' f | 1 +\n 1 file changed\ndiff --git a/f b/f\n+++ b/f\n+ok',
        stderr: '',
      },
    ],
  })
  const happyWire = wireSandbox(happyFake)
  const happyOnLogs = []
  const happyArtifact = await claudeCode.createProvider().run(
    {
      ...spec,
      baseBranch: 'release/v2',
      allowedHosts: ['api.example-app.com'],
      model: 'claude-opus-5-5',
    },
    {
      env: {
        GITHUB_TOKEN: GH_TOKEN,
        ANTHROPIC_API_KEY: ANTHROPIC_KEY,
        ANTHROPIC_BASE_URL: 'https://broker.example/mcp',
        ANTHROPIC_AUTH_TOKEN: 'test-fake-broker-token',
        ARBITRARY_KEY: 'must-not-passthrough',
      },
      onLog: (line) => {
        happyOnLogs.push(line)
        throw new Error('sink exploded')
      },
    },
  )

  // 4. Usage fallback (cli.usage) + is_error: true + no GITHUB_TOKEN + default model
  const fallbackFake = makeFakeSandbox({
    execResults: [
      { exitCode: 0, stdout: '', stderr: '' }, // clone
      { exitCode: 0, stdout: '', stderr: '' }, // install
      {
        exitCode: 0,
        stdout: JSON.stringify({
          is_error: true,
          result: 'model failed',
          usage: {
            input_tokens: 10,
            output_tokens: 5,
            cache_read_input_tokens: 2,
            cache_creation_input_tokens: 1,
          },
        }),
        stderr: '',
      },
      { exitCode: 0, stdout: '', stderr: '' }, // diff
    ],
  })
  const fallbackWire = wireSandbox(fallbackFake)
  const fallbackArtifact = await claudeCode
    .createProvider({ cliPackage: '@anthropic-ai/claude-code@2.1.300' })
    .run(spec, { env: { ANTHROPIC_API_KEY: ANTHROPIC_KEY } })

  // 5. Validation before sandbox creation
  const valFake = makeFakeSandbox()
  const valWire = wireSandbox(valFake)
  const badRepoUrls = []
  for (const repoUrl of [
    'http://github.com/acme/widgets',
    'https://gitlab.com/acme/widgets',
    'https://github.com/acme/widgets/extra/deep',
    'https://github.com/acme/widgets?token=x; curl evil',
    "https://github.com/acme/widgets'; touch /tmp/pwned",
    'https://github.com/../acme/widgets',
  ]) {
    badRepoUrls.push(
      summarizeArtifact(
        await claudeCode
          .createProvider()
          .run({ ...spec, repoUrl }, { env: { GITHUB_TOKEN: GH_TOKEN } }),
      ),
    )
  }
  const badTokens = []
  for (const GITHUB_TOKEN of ['short', 'test-fake-gh-token-value', 'x; curl evil', 'ghp_short']) {
    badTokens.push(
      summarizeArtifact(await claudeCode.createProvider().run(spec, { env: { GITHUB_TOKEN } })),
    )
  }
  const badHosts = []
  for (const allowedHosts of [
    ["evil.com/'; curl evil"],
    ['sub..host'],
    ['host with spaces'],
    ["host'); touch /tmp/pwned"],
  ]) {
    badHosts.push(
      summarizeArtifact(
        await claudeCode
          .createProvider()
          .run({ ...spec, allowedHosts }, { env: { GITHUB_TOKEN: GH_TOKEN } }),
      ),
    )
  }

  // 6. Bare sandbox without applyNetwork
  const bareFake = makeFakeSandbox({ withNetwork: false })
  const bareWire = wireSandbox(bareFake)
  const bareArtifact = await claudeCode.createProvider().run(spec, {
    env: { GITHUB_TOKEN: GH_TOKEN, ANTHROPIC_API_KEY: ANTHROPIC_KEY },
  })

  // 7. Egress failures: allowed host unreachable & canary reachable
  const unreachableFake = makeFakeSandbox({ probeExit: { 'cdn.example-app.com': 1 } })
  const unreachableWire = wireSandbox(unreachableFake)
  const unreachableArtifact = await claudeCode
    .createProvider()
    .run(
      { ...spec, allowedHosts: ['api.example-app.com', 'cdn.example-app.com'] },
      { env: { GITHUB_TOKEN: GH_TOKEN } },
    )

  const canaryFake = makeFakeSandbox({ probeExit: { 'example.com': 0 } })
  const canaryWire = wireSandbox(canaryFake)
  const canaryArtifact = await claudeCode
    .createProvider()
    .run(spec, { env: { GITHUB_TOKEN: GH_TOKEN } })

  // 8. Clone failure redacts token & destroys sandbox
  const cloneFailFake = makeFakeSandbox({
    execResults: [
      { exitCode: 0, stdout: '', stderr: '' }, // askpass stage
      {
        exitCode: 128,
        stdout: '',
        stderr: `fatal: could not read Username for https://x-access-token:${GH_TOKEN}@github.com`,
      },
      { exitCode: 0, stdout: '', stderr: '' }, // askpass cleanup
    ],
  })
  const cloneFailWire = wireSandbox(cloneFailFake)
  const cloneFailArtifact = await claudeCode
    .createProvider()
    .run(spec, { env: { GITHUB_TOKEN: GH_TOKEN } })

  // 9. Timeout error
  const timeoutFake = makeFakeSandbox({ execThrowOn: 'claude -p' })
  const timeoutWire = wireSandbox(timeoutFake)
  const timeoutArtifact = await claudeCode.createProvider().run(spec, {
    env: { ANTHROPIC_API_KEY: ANTHROPIC_KEY },
  })

  // 10. Pre-aborted signal
  const cancelFake = makeFakeSandbox()
  const cancelWire = wireSandbox(cancelFake)
  const ac = new AbortController()
  ac.abort()
  const cancelArtifact = await claudeCode.createProvider().run(spec, { env: {}, signal: ac.signal })

  console.log(
    JSON.stringify({
      name: claudeCode.provider.name,
      runtimeAllowedHosts: claudeCode.RUNTIME_ALLOWED_HOSTS,
      redactionCases,
      missingSandbox,
      happy: {
        artifact: summarizeArtifact(happyArtifact),
        onLogs: happyOnLogs,
        ...happyWire,
        ...happyFake.snapshot(),
      },
      fallback: {
        artifact: summarizeArtifact(fallbackArtifact),
        ...fallbackWire,
        ...fallbackFake.snapshot(),
      },
      validation: {
        badRepoUrls,
        badTokens,
        badHosts,
        ...valWire,
        ...valFake.snapshot(),
      },
      bare: {
        artifact: summarizeArtifact(bareArtifact),
        ...bareWire,
        ...bareFake.snapshot(),
      },
      unreachable: {
        artifact: summarizeArtifact(unreachableArtifact),
        ...unreachableWire,
        ...unreachableFake.snapshot(),
      },
      canary: {
        artifact: summarizeArtifact(canaryArtifact),
        ...canaryWire,
        ...canaryFake.snapshot(),
      },
      cloneFail: {
        artifact: summarizeArtifact(cloneFailArtifact),
        ...cloneFailWire,
        ...cloneFailFake.snapshot(),
      },
      timeout: {
        artifact: summarizeArtifact(timeoutArtifact),
        ...timeoutWire,
        ...timeoutFake.snapshot(),
      },
      cancel: {
        artifact: summarizeArtifact(cancelArtifact),
        ...cancelWire,
        ...cancelFake.snapshot(),
      },
    }),
  )
} else if (input.vendor === 'pi') {
  const { successRun, errorRun } = input
  const spec = {
    repoUrl: 'https://github.com/acme/widgets',
    instructions: 'Fix the failing test.',
  }
  const env = { GITHUB_TOKEN: GH_TOKEN, ANTHROPIC_API_KEY: ANTHROPIC_KEY }

  // 1. Model resolution & event summarization helpers
  const modelCases = [
    'claude-sonnet-5-5',
    'minimax-m3',
    'minimax-m3.1-flash',
    'minimax-m4',
    'gpt-6.3-astra',
    'gpt-6.2-sol',
    'gpt-6.2-astra',
    'gemini-4-neon',
    'deepseek-v4-flash',
    'deepseek-v4-flash-vision-exp',
    'kimi-k3.1-pro',
    'openrouter/qwen/qwen3-coder',
    'anthropic/claude-opus-5-5:high',
    'glm-5.3',
    'zai/glm-5.3',
    '/leading-slash',
    'trailing-slash/',
  ].map((id) => ({
    id,
    result: captureSync(() => pi.resolvePiModel(id, pi.DEFAULT_MODEL_MAP, pi.PI_PROVIDERS)),
  }))

  const splitSample = pi.splitJsonlRecords('{"a":"x\u2028y"}\r\n{"b":"p\u2029q"}\n\n')
  const summarySuccess = pi.summarizePiEvents(successRun)
  const summaryError = pi.summarizePiEvents(errorRun)
  const cutStream = pi.splitJsonlRecords(successRun).slice(0, 9).join('\n')
  const summaryCut = pi.summarizePiEvents(cutStream)
  const summaryRetryFailed = pi.summarizePiEvents(
    [
      '{"type":"auto_retry_start","attempt":1,"maxAttempts":3,"delayMs":2000,"errorMessage":"529 overloaded"}',
      '{"type":"auto_retry_end","success":false,"attempt":3,"finalError":"529 overloaded"}',
      '{"type":"tool_execution_start","toolName":"bash","args":{"command":"npm test"}}',
      '{"type":"tool_execution_end","toolName":"bash","isError":true}',
      '{"type":"agent_settled"}',
    ].join('\n'),
  )
  const summaryRetryRecovered = pi.summarizePiEvents(
    [
      '{"type":"auto_retry_end","success":false,"finalError":"x"}',
      '{"type":"auto_retry_end","success":true,"attempt":2}',
    ].join('\n'),
  )
  const summaryUnparsed = pi.summarizePiEvents('not json\n{"type":"agent_settled"}\n')

  // 2. Missing sandbox provider
  const missingSandbox = await capture(() => pi.createProvider().run(spec, { env }))

  const ok = (stdout = '') => ({ exitCode: 0, stdout, stderr: '' })
  const fail = (stderr = '') => ({ exitCode: 1, stdout: '', stderr })
  const setupOk = () => [ok(), ok(), ok(), ok(), ok()] // askpass stage, clone, cleanup, node check, install

  // 3. Happy path with success-synthetic.jsonl
  const happyFake = makeFakeSandbox({
    execResults: [
      ...setupOk(),
      ok(successRun),
      ok('1 file changed\ndiff --git a/f b/f\n+++ b/f\n'),
    ],
  })
  const happyWire = wireSandbox(happyFake)
  const happyArtifact = await pi.createProvider().run(spec, { env })

  // 4. Custom config + deepseek + approveProjectFiles + tools + thinking suffix match
  const deepseekSuccess = successRun
    .replaceAll('"provider":"anthropic"', '"provider":"deepseek"')
    .replaceAll('"model":"claude-sonnet-5-5"', '"model":"deepseek-v4-pro"')
  const deepseekFake = makeFakeSandbox({
    execResults: [...setupOk(), ok(deepseekSuccess), ok('')],
  })
  const deepseekWire = wireSandbox(deepseekFake)
  const deepseekArtifact = await pi
    .createProvider({
      approveProjectFiles: true,
      tools: ['read', 'bash', 'edit', 'write', 'grep'],
      cliPackage: '@earendil-works/pi-coding-agent@1.0.1',
    })
    .run(
      { ...spec, model: 'deepseek-v4-pro' },
      { env: { GITHUB_TOKEN: GH_TOKEN, DEEPSEEK_API_KEY: DEEPSEEK_KEY } },
    )

  const thinkingFake = makeFakeSandbox({
    execResults: [...setupOk(), ok(successRun), ok('')],
  })
  const thinkingWire = wireSandbox(thinkingFake)
  const thinkingArtifact = await pi
    .createProvider()
    .run({ ...spec, model: 'anthropic/claude-sonnet-5-5:high' }, { env })

  // 5. Real 401 stream (exits 0 -> failed)
  const err401Fake = makeFakeSandbox({ execResults: [...setupOk(), ok(errorRun), ok('')] })
  wireSandbox(err401Fake)
  const err401Artifact = await pi
    .createProvider()
    .run({ ...spec, model: 'anthropic/claude-haiku-4-5' }, { env })

  // 6. Stream ends before agent_settled
  const cutFake = makeFakeSandbox({ execResults: [...setupOk(), ok(cutStream), ok('')] })
  wireSandbox(cutFake)
  const cutArtifact = await pi.createProvider().run(spec, { env })

  // 7. No session header + unparsed record
  const noHeaderFake = makeFakeSandbox({
    execResults: [
      ...setupOk(),
      { exitCode: 0, stdout: 'garbage\n{"type":"agent_settled"}\n', stderr: 'warn stderr' },
      ok(''),
    ],
  })
  wireSandbox(noHeaderFake)
  const noHeaderArtifact = await pi.createProvider().run(spec, { env })

  // 8. Aborted stopReason -> cancelled
  const abortedStream = successRun.replace('"stopReason":"stop"', '"stopReason":"aborted"')
  const abortedFake = makeFakeSandbox({ execResults: [...setupOk(), ok(abortedStream), ok('')] })
  wireSandbox(abortedFake)
  const abortedArtifact = await pi.createProvider().run(spec, { env })

  // 9. Exhausted retries -> failed
  const retriedStream = successRun.replace(
    '{"type":"agent_settled"}',
    '{"type":"auto_retry_end","success":false,"finalError":"529 overloaded"}\n{"type":"agent_settled"}',
  )
  const retriedFake = makeFakeSandbox({ execResults: [...setupOk(), ok(retriedStream), ok('')] })
  wireSandbox(retriedFake)
  const retriedArtifact = await pi.createProvider().run(spec, { env })

  // 10. Wrong model answered -> failed
  const wrongModelFake = makeFakeSandbox({ execResults: [...setupOk(), ok(successRun), ok('')] })
  wireSandbox(wrongModelFake)
  const wrongModelArtifact = await pi
    .createProvider()
    .run({ ...spec, model: 'claude-opus-5-5' }, { env })

  // 11. Validation before sandbox creation
  const valFake = makeFakeSandbox()
  const valWire = wireSandbox(valFake)
  const badRepo = summarizeArtifact(
    await pi.createProvider().run({ ...spec, repoUrl: 'https://gitlab.com/acme/widgets' }, { env }),
  )
  const badTok = summarizeArtifact(
    await pi
      .createProvider()
      .run(spec, { env: { GITHUB_TOKEN: 'bad', ANTHROPIC_API_KEY: ANTHROPIC_KEY } }),
  )
  const unmappedModel = summarizeArtifact(
    await pi.createProvider().run({ ...spec, model: 'sonnet' }, { env }),
  )
  const unknownProvider = summarizeArtifact(
    await pi.createProvider().run({ ...spec, model: 'zai/glm-5.3' }, { env }),
  )
  const missingKey = summarizeArtifact(
    await pi
      .createProvider()
      .run({ ...spec, model: 'gpt-5.5' }, { env: { GITHUB_TOKEN: GH_TOKEN } }),
  )
  const badHost = summarizeArtifact(
    await pi.createProvider().run({ ...spec, allowedHosts: ['sub..host'] }, { env }),
  )

  // 12. Bare sandbox without applyNetwork
  const bareFake = makeFakeSandbox({ withNetwork: false })
  const bareWire = wireSandbox(bareFake)
  const bareArtifact = await pi.createProvider().run(spec, { env })

  // 13. Egress failures
  const unreachableFake = makeFakeSandbox({ probeExit: { 'api.anthropic.com': 1 } })
  wireSandbox(unreachableFake)
  const unreachableArtifact = await pi
    .createProvider()
    .run({ ...spec, allowedHosts: ['api.example-app.com'] }, { env })

  const canaryFake = makeFakeSandbox({ probeExit: { 'example.com': 0 } })
  wireSandbox(canaryFake)
  const canaryArtifact = await pi.createProvider().run(spec, { env })

  // 14. Old Node (< 22.19)
  const oldNodeFake = makeFakeSandbox({ execResults: [ok(), ok(), ok(), fail()] })
  wireSandbox(oldNodeFake)
  const oldNodeArtifact = await pi.createProvider().run(spec, { env })

  // 15. Clone failure redacts token & destroys sandbox
  const cloneFailFake = makeFakeSandbox({
    execResults: [
      ok(),
      { exitCode: 128, stdout: '', stderr: `fatal: https://x-access-token:${GH_TOKEN}@github.com` },
      ok(),
    ],
  })
  const cloneFailWire = wireSandbox(cloneFailFake)
  const cloneFailArtifact = await pi.createProvider().run(spec, { env })

  // 16. Pre-aborted signal
  const cancelFake = makeFakeSandbox()
  const cancelWire = wireSandbox(cancelFake)
  const ac = new AbortController()
  ac.abort()
  const cancelArtifact = await pi.createProvider().run(spec, { env, signal: ac.signal })

  console.log(
    JSON.stringify({
      name: pi.provider.name,
      runtimeAllowedHosts: pi.RUNTIME_ALLOWED_HOSTS,
      defaultCliPackage: pi.DEFAULT_PI_CLI_PACKAGE,
      providers: pi.PI_PROVIDERS,
      defaultModelMap: pi.DEFAULT_MODEL_MAP,
      modelCases,
      splitSample,
      summarySuccess,
      summaryError,
      summaryCut,
      summaryRetryFailed,
      summaryRetryRecovered,
      summaryUnparsed,
      missingSandbox,
      happy: {
        artifact: summarizeArtifact(happyArtifact),
        ...happyWire,
        ...happyFake.snapshot(),
      },
      deepseek: {
        artifact: summarizeArtifact(deepseekArtifact),
        ...deepseekWire,
        ...deepseekFake.snapshot(),
      },
      thinking: {
        artifact: summarizeArtifact(thinkingArtifact),
        ...thinkingWire,
        ...thinkingFake.snapshot(),
      },
      err401: summarizeArtifact(err401Artifact),
      cut: summarizeArtifact(cutArtifact),
      noHeader: summarizeArtifact(noHeaderArtifact),
      aborted: summarizeArtifact(abortedArtifact),
      retried: summarizeArtifact(retriedArtifact),
      wrongModel: summarizeArtifact(wrongModelArtifact),
      validation: {
        badRepo,
        badTok,
        unmappedModel,
        unknownProvider,
        missingKey,
        badHost,
        ...valWire,
        ...valFake.snapshot(),
      },
      bare: {
        artifact: summarizeArtifact(bareArtifact),
        ...bareWire,
        ...bareFake.snapshot(),
      },
      unreachable: {
        artifact: summarizeArtifact(unreachableArtifact),
        ...unreachableFake.snapshot(),
      },
      canary: summarizeArtifact(canaryArtifact),
      oldNode: summarizeArtifact(oldNodeArtifact),
      cloneFail: {
        artifact: summarizeArtifact(cloneFailArtifact),
        ...cloneFailWire,
      },
      cancel: {
        artifact: summarizeArtifact(cancelArtifact),
        ...cancelWire,
      },
    }),
  )
} else {
  throw new Error(`Unknown vendor: ${input.vendor}`)
}
