import { text as readStdin } from 'node:stream/consumers'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as aiTools from '@molecule/api-ai-tools'

const input = JSON.parse((await readStdin(process.stdin)) || '{}')

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'mol-ai-tools-ref-'))
}

if (input.mode === 'schemas_prompt_catalog') {
  const dir = makeTempDir()
  try {
    mkdirSync(join(dir, '.agents/skills/alpha'), { recursive: true })
    writeFileSync(
      join(dir, '.agents/skills/alpha/SKILL.md'),
      '---\nname: alpha-skill\ndescription: Alpha skill description\n---\n# Alpha\nBody here.\n',
    )
    mkdirSync(join(dir, '.claude/skills/beta'), { recursive: true })
    writeFileSync(
      join(dir, '.claude/skills/beta/SKILL.md'),
      '# Beta Heading\n\nFallback paragraph description.\n',
    )
    mkdirSync(join(dir, '.claude/skills/alpha'), { recursive: true })
    writeFileSync(
      join(dir, '.claude/skills/alpha/SKILL.md'),
      '---\nname: alpha-skill\ndescription: Duplicate ignored\n---\n',
    )

    const backend = aiTools.createLocalBackend(dir)
    const discovered = (await aiTools.discoverSkills(backend)).sort((a, b) =>
      a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
    )

    const prompt = aiTools.buildAgentPrompt({
      agentName: 'TestAgent',
      projectRoot: '/workspace/demo',
      tools: ['read_file', 'write_file', 'custom_tool'],
      projectDocs: '## Docs\nProject notes.',
      skills: ['Use tests.'],
      discoveredSkills: discovered,
      customSections: ['## Extra\nCustom section.'],
    })

    const makeTool = (name, description) => ({
      name,
      description,
      parameters: { type: 'object', properties: {}, required: [] },
      execute: async () => ({ ok: true }),
    })
    const all = [
      makeTool('read_file', 'Read files'),
      makeTool('write_file', 'Write files'),
      makeTool('deploy_app', 'Deploy application to production'),
      makeTool('read_logs', 'Read runtime server logs'),
    ]
    const loadedEvents = []
    const catalog = aiTools.createDeferredToolCatalog({
      available: () => all,
      initialNames: new Set(['read_file', 'write_file']),
      onLoad: (names) => loadedEvents.push([...names]),
    })

    const initialSelected = catalog.select().map((t) => t.name)
    const initialLoaderDesc = catalog.loader.description
    const listAll = await catalog.loader.execute({})
    const searchDeploy = await catalog.loader.execute({ query: 'deploy' })
    const loadOne = await catalog.loader.execute({ names: ['deploy_app', 'nonexistent'] })
    const afterLoadSelected = catalog.select().map((t) => t.name)
    const afterLoaderDesc = catalog.loader.description
    const loadRest = await catalog.loader.execute({ names: ['read_logs'] })
    const allLoadedSelected = catalog.select().map((t) => t.name)

    const schemaSummary = Object.fromEntries(
      Object.entries(aiTools.TOOL_SCHEMAS).map(([k, v]) => {
        const parameters =
          k === 'load_skill' &&
          v.parameters?.properties?.name?.description ===
            'Skill name (e.g. "api-patterns", "styling") or relative path to SKILL.md.'
            ? {
                ...v.parameters,
                properties: {
                  ...v.parameters.properties,
                  name: {
                    ...v.parameters.properties.name,
                    description:
                      'Skill name (e.g. "database", "security") or relative path to SKILL.md.',
                  },
                },
              }
            : v.parameters
        return [k, { name: v.name, description: v.description, parameters }]
      }),
    )

    process.stdout.write(
      JSON.stringify({
        schemaNames: Object.keys(aiTools.TOOL_SCHEMAS),
        schemas: schemaSummary,
        discovered,
        prompt,
        catalog: {
          initialSelected,
          initialLoaderDesc,
          listAll,
          searchDeploy,
          loadOne,
          afterLoadSelected,
          afterLoaderDesc,
          loadRest,
          allLoadedSelected,
          loadedEvents,
        },
      }),
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
} else if (input.mode === 'normalizer_diff_plan') {
  const execSchema = aiTools.TOOL_SCHEMAS.exec_command
  const editSchema = aiTools.TOOL_SCHEMAS.edit_file

  const norm1 = aiTools.normalizeToolInput(execSchema, { cmd: 'echo hi', dir: '/app' })
  const norm2 = aiTools.normalizeToolInput(editSchema, {
    file: 'a.ts',
    oldString: 'foo',
    newString: 'bar',
    replaceAll: true,
  })
  const norm3 = aiTools.normalizeToolInput(execSchema, { wrong: 1 })
  const normNull = aiTools.normalizeToolInput(execSchema, null)
  const missErr = aiTools.missingParamError(execSchema, norm3.input, norm3.missing)

  const guarded = aiTools.guardToolExecute(execSchema, async (inp) => {
    if (inp.command === 'throw_input') throw new aiTools.ToolInputError('custom input error')
    if (inp.command === 'throw_secret') throw new Error('boom API_KEY=supersecret123')
    if (!inp.command) throw new Error('undefined command')
    return { ran: inp.command }
  })
  const gAlias = await guarded({ cmd: 'ls' })
  const gMissing = await guarded({ foo: 'bar' })
  const gInputErr = await guarded({ command: 'throw_input' })
  const gSecretErr = await guarded({ command: 'throw_secret' })

  const wrappedTool = aiTools.guardAITool({
    name: 'exec_command',
    description: 'run',
    parameters: execSchema.parameters,
    execute: async (inp) => ({ got: inp.command }),
  })
  const gWrapped = await wrappedTool.execute({ script: 'pwd' })

  const diffSame = aiTools.diffLineCount(['a', 'b'], ['a', 'b'])
  const diffEdit = aiTools.diffLineCount(['a', 'b', 'c'], ['a', 'B', 'c', 'd'])
  const diffEmpty = aiTools.diffLineCount([], ['x', 'y'])

  const plan = aiTools.createCommandPlan([
    { id: 'build', command: 'npm run build' },
    { id: 'e2e', command: 'npx playwright test e2e/auth.spec.ts' },
  ])
  const wrappedCmd = aiTools.commandWithPlan('bash /tmp/run.sh', plan)
  const parsedPlan = aiTools.commandPlan(wrappedCmd)
  const logical = aiTools.logicalCommandText(wrappedCmd)
  const stepLog = `${plan.steps[0].startMarker}\nbuilding...\n${plan.steps[0].endMarker}\n${plan.steps[1].startMarker}\nRunning 2 tests\n`
  const stepViewActive = aiTools.commandStepView(wrappedCmd, stepLog)
  const stepViewDone = aiTools.commandStepView(
    wrappedCmd,
    `${stepLog}2 passed\n${plan.steps[1].endMarker}\n`,
  )
  const awkScript = aiTools.commandPlanLogRead(plan, 4000000)

  process.stdout.write(
    JSON.stringify({
      norm1,
      norm2,
      norm3,
      normNull,
      missErr,
      gAlias,
      gMissing,
      gInputErr,
      gSecretErr,
      gWrapped,
      diffSame,
      diffEdit,
      diffEmpty,
      plan: {
        stepCount: plan.steps.length,
        stepIds: plan.steps.map((s) => s.id),
        parsedMatches:
          parsedPlan !== null &&
          parsedPlan.id === plan.id &&
          parsedPlan.steps.length === plan.steps.length,
        logical,
        stepViewActive,
        stepViewDone,
        hasAwkScript: awkScript.includes(plan.steps[0].startMarker),
      },
    }),
  )
} else if (input.mode === 'shell_and_analyzers') {
  const durations = {
    s15: aiTools.durationSeconds('15'),
    s2m: aiTools.durationSeconds('2m'),
    s1h: aiTools.durationSeconds('1h'),
    s500ms: aiTools.durationSeconds('500ms'),
    bad: aiTools.durationSeconds('abc'),
  }
  const bg = {
    yes: aiTools.endsInBackground('node server.js &'),
    andAnd: aiTools.endsInBackground('npm run build && npm test'),
    redir: aiTools.endsInBackground('cmd 2>&1'),
  }
  const segs = aiTools.commandSegments(
    'FOO=1 timeout 30 npx playwright test e2e/a.spec.ts | tail -20',
  )
  const subs = aiTools.commandSubstitutions('echo $(cat a.txt) `date`')
  const execs = aiTools.executedCommands('sh -c "ls && env"')
  const located = aiTools.locatedCommandSegments('cd app && npx playwright test > /tmp/pw.log 2>&1')
  const argEnd = aiTools.statementArgumentEnd('npx playwright test a.spec.ts 2>&1 | tail -5', 0, 29)
  const boundary = aiTools.statementBoundary('(npx playwright test | tail -5)', 23, 31)
  const timeoutSec = aiTools.commandTimeoutSeconds('timeout -k 5 120 npx playwright test')
  const withoutTo = aiTools.withoutTimeoutWrapper(
    'timeout 120 npx playwright test e2e/a.spec.ts',
    (s) => /^playwright\s+test\b/.test(s.text),
  )
  const inCmdPos = {
    yes: aiTools.runsInCommandPosition('cd app && npx playwright test', /^playwright\s+test\b/),
    no: aiTools.runsInCommandPosition('grep "playwright test" README.md', /^playwright\s+test\b/),
  }

  const noTests = {
    list: aiTools.commandRunsNoTests('npx playwright test --list'),
    help: aiTools.commandRunsNoTests('npx playwright test --help'),
    install: aiTools.commandRunsNoTests('npx playwright install chromium'),
    real: aiTools.commandRunsNoTests('npx playwright test e2e/a.spec.ts'),
  }

  const filterRemovable = aiTools.outputFilterAfterRunner(
    'npx playwright test | grep FAIL | tail -20',
    (s) => /^playwright\s+test\b/.test(s.text),
  )
  const filterTee = aiTools.outputFilterAfterRunner('npx playwright test | tee out.log', (s) =>
    /^playwright\s+test\b/.test(s.text),
  )

  const pipeNoteZeroErr = aiTools.pipelineExitCodeNote(
    'npx tsc --noEmit | head -20',
    0,
    'src/app.ts(10,5): error TS2322: Type string is not assignable to type number.',
  )
  const pipeNoteClean = aiTools.pipelineExitCodeNote('npx tsc --noEmit', 0, '')

  const failConn = aiTools.classifyRunFailure('Error: connect ECONNREFUSED 127.0.0.1:4000')
  const failTimeout = aiTools.classifyRunFailure(
    'TimeoutError: page.waitForSelector: Timeout 5000ms exceeded.',
  )
  const failAssert = aiTools.classifyRunFailure('Error: expect(received).toBe(expected)')
  const allConnTrue = aiTools.allConnectionFailures([failConn, failConn])
  const allConnFalse = aiTools.allConnectionFailures([failConn, failAssert])

  const summaryFinished = aiTools.suiteSummary(
    'Running 10 tests using 1 worker\n  8 passed (5.2s)\n  2 failed\n',
  )
  const summaryPartial = aiTools.suiteSummary(
    'Running 10 tests using 1 worker\n  ✓ 1 a.spec.ts\n  ✓ 2 b.spec.ts\n',
  )
  const exitCodeUnpiped = aiTools.suiteRunExitCode(1, '2 failed\n8 passed (5s)', false)
  const exitCodePipedZeroWithFail = aiTools.suiteRunExitCode(0, '2 failed\n8 passed (5s)', true)
  const cut = aiTools.commandCutRun(
    'timeout 60 npx playwright test | tail -20',
    { exitCode: 124, stdout: 'Running 10 tests using 1 worker\n  ✓ 1 a.spec.ts\n', stderr: '' },
    65_000,
    120,
  )
  const cutSentence = cut ? aiTools.cutRunSentence(cut) : null
  const cutFacts = cut ? aiTools.cutRunFacts({ status: aiTools.CUT_AT_BUDGET, cutRun: cut }) : null
  const runStateCut = aiTools.commandRunState({ status: aiTools.CUT_AT_BUDGET })
  const runStateOk = aiTools.commandRunState({ exitCode: 0 })

  const inlinePy = aiTools.inlineLocalScriptCommand("python3 -c 'print(1)'")
  const inlineSuite = aiTools.inlineLocalScriptCommand('npx playwright test')
  const inlineSentence = aiTools.inlineScriptRunawaySentence('python3', 20)

  const sleepYes = aiTools.leadingSleepPeek('sleep 15 && tail -20 /tmp/pw.log')
  const sleepShort = aiTools.leadingSleepPeek('sleep 2 && echo hi')

  const leak = aiTools.standaloneBrowserLeak(
    "import { chromium } from 'playwright';\nconst browser = await chromium.launch();\nconst page = await browser.newPage();\nawait page.goto('http://localhost:3000');\n",
  )
  const noLeak = aiTools.standaloneBrowserLeak(
    "import { chromium } from 'playwright';\nconst browser = await chromium.launch();\ntry { await browser.newPage(); } finally { await browser.close(); }\n",
  )
  const probeRefusal = aiTools.browserProbeRefusal(
    { variable: 'browser', script: 'probe.mjs' },
    290,
    true,
  )
  const probeAdvice = aiTools.browserProbeOverBudgetAdvice({
    variable: 'browser',
    script: 'probe.mjs',
  })

  const startsSrv = {
    yes: aiTools.startsServerProgram('npx vite preview --port 4173'),
    bg: aiTools.startsServerProgram('npx vite preview --port 4173 &'),
    no: aiTools.startsServerProgram('npm run build'),
  }
  const fgSrv = await aiTools.foregroundServerCommand('npx vite --port 5173', async () => '')
  const srvRefusal = fgSrv ? aiTools.serverCommandRefusal(fgSrv, 290) : null
  const fgProbe = await aiTools.foregroundBrowserProbe(
    'node /tmp/probe.mjs',
    async () => 'const browser = await chromium.launch();\nawait browser.newPage();\n',
  )

  process.stdout.write(
    JSON.stringify({
      durations,
      bg,
      segs,
      subs,
      execs,
      located: located.map((l) => ({
        program: l.segment?.program ?? null,
        redirectTarget: l.redirectTarget,
        separator: l.separator,
        terminator: l.terminator,
      })),
      argEnd,
      boundary,
      timeoutSec,
      withoutTo,
      inCmdPos,
      noTests,
      filterRemovable,
      filterTee,
      pipeNoteZeroErr,
      pipeNoteClean,
      failConn,
      failTimeout,
      failAssert,
      allConnTrue,
      allConnFalse,
      summaryFinished,
      summaryPartial,
      exitCodeUnpiped,
      exitCodePipedZeroWithFail,
      cut,
      cutSentence,
      cutFacts,
      runStateCut,
      runStateOk,
      INLINE_SCRIPT_BUDGET_MS: aiTools.INLINE_SCRIPT_BUDGET_MS,
      inlinePy,
      inlineSuite,
      inlineSentence,
      MIN_PEEK_SLEEP_SECONDS: aiTools.MIN_PEEK_SLEEP_SECONDS,
      sleepYes,
      sleepShort,
      leak,
      noLeak,
      probeRefusal,
      probeAdvice,
      startsSrv,
      fgSrv,
      srvRefusal,
      fgProbe,
      SERVER_OVER_BUDGET_ADVICE: aiTools.SERVER_OVER_BUDGET_ADVICE,
    }),
  )
} else if (input.mode === 'suite_playwright_trace') {
  const withoutHd = aiTools.withoutHeredocs("cat <<'EOF'\nplaywright test\nEOF\necho ok")
  const targets = {
    local: aiTools.suiteCommandTarget('npx playwright test'),
    deployed: aiTools.suiteCommandTarget('BASE_URL=https://app.example.com npx playwright test'),
    pwTarget: aiTools.playwrightCommandTarget(
      'APP_URL=https://staging.example.com npx playwright test',
    ),
  }
  const hasCfg = {
    yes: aiTools.namesSuiteConfig('npx playwright test --config=pw.config.ts'),
    no: aiTools.namesSuiteConfig('npx playwright test'),
  }
  const withCfg = aiTools.withSuiteConfig('npx playwright test e2e/a.spec.ts', 'e2e/pw.config.ts')
  const runDir = aiTools.suiteRunDirectory('cd /workspace/app && npx playwright test', '/workspace')
  const scopedRerun = aiTools.scopedRerunCommand(
    'npx playwright test --reporter=list',
    ['e2e/auth.spec.ts:12'],
    ['should skip me'],
    'pw.config.ts',
    '/workspace',
    [{ name: 'TEST_MODE', value: 'fullstack' }],
  )
  const withEnv = aiTools.withRunEnv('npx playwright test', [
    { name: 'TEST_MODE', value: 'fullstack' },
  ])
  const resolvedSel = aiTools.resolvePlaywrightSelectionPaths(
    'cd /workspace/e2e && npx playwright test ./auth.spec.ts:12',
    '/workspace',
  )
  const inTheWay = aiTools.suiteRunInTheWay({ target: 'local' }, [
    { runsSuite: true, target: 'local', stoppedByCommand: false },
  ])
  const diagRun = {
    narrowed: aiTools.isDiagnosisRun('npx playwright test e2e/auth.spec.ts'),
    whole: aiTools.isDiagnosisRun('npx playwright test'),
    maxFail: aiTools.isDiagnosisRun('npx playwright test --max-failures=1'),
    approvedExcl: aiTools.isDiagnosisRun('npx playwright test --grep-invert "skip me"', {
      approvedExclusions: ['skip me'],
    }),
  }

  const timings = aiTools.playwrightAttemptTimings({
    startTime: new Date('2026-01-01T00:00:00.000Z'),
    duration: 5000,
    steps: [
      {
        title: 'goto',
        category: 'pw:api',
        startTime: new Date('2026-01-01T00:00:00.100Z'),
        duration: 400,
        location: { file: 'e2e/a.spec.ts', line: 10, column: 5 },
        steps: [
          {
            title: 'inner',
            category: 'expect',
            startTime: new Date('2026-01-01T00:00:00.200Z'),
            duration: -1,
            steps: [],
          },
        ],
      },
    ],
  })

  const rawReport = JSON.stringify({
    stats: { expected: 2, skipped: 0, unexpected: 1, flaky: 0, duration: 1234 },
    suites: [
      {
        title: 'e2e/auth.spec.ts',
        file: 'e2e/auth.spec.ts',
        specs: [
          {
            id: 'spec-1',
            title: 'logs in',
            file: 'e2e/auth.spec.ts',
            line: 12,
            column: 3,
            tests: [
              {
                projectName: 'chromium',
                status: 'unexpected',
                results: [
                  {
                    retry: 0,
                    status: 'failed',
                    duration: 850,
                    errors: [{ message: 'Error: TOKEN=abc123 failed' }],
                    attachments: [
                      {
                        name: 'trace',
                        contentType: 'application/zip',
                        path: '/tmp/test-results/auth-logs-in/trace.zip',
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  })
  const reportSummary = aiTools.summarizePlaywrightReport(rawReport, {
    path: '/tmp/run.playwright.json',
    sanitize: aiTools.redactSecrets,
  })
  const invalidReport = aiTools.summarizePlaywrightReport('{not json', {
    path: '/tmp/bad.playwright.json',
  })
  const reportHelpers = {
    carriesComplete: aiTools.reportCarriesIdentities('complete'),
    carriesMissing: aiTools.reportCarriesIdentities('missing'),
    attPaths: aiTools.reportTestAttachmentPaths(reportSummary.failures[0]),
    artDir: aiTools.reportTestArtifactDir(reportSummary.failures[0]),
    writesTo: aiTools.commandWritesReportTo(
      "export PLAYWRIGHT_JSON_OUTPUT_FILE='/tmp/a.playwright.json'; npx playwright test",
      '/tmp/a.playwright.json',
    ),
    pathFor: aiTools.playwrightReportPathFor('mol-bg-1-abc'),
  }

  const feedbackSourceChecks = {
    ts: aiTools.isPlaywrightFeedbackSource('app/src/App.tsx'),
    spec: aiTools.isPlaywrightFeedbackSource('e2e/auth.spec.ts'),
    md: aiTools.isPlaywrightFeedbackSource('README.md'),
  }
  const feedbackSpecs = aiTools.selectFeedbackSpecs(
    {
      root: '/workspace',
      sources: [{ path: '/workspace/app/src/App.tsx', content: 'export const x = 1' }],
      specs: [
        {
          path: '/workspace/e2e/auth.spec.ts',
          content: 'test("a", () => {})',
          command: 'npx playwright test',
          cwd: '/workspace',
        },
      ],
    },
    ['/workspace/app/src/App.tsx'],
  )
  let runCalls = 0
  const fb = aiTools.createPlaywrightFeedback({
    load: async () => ({
      root: '/workspace',
      sources: [{ path: '/workspace/app/src/App.tsx', content: 'export const x = 1' }],
      specs: [
        {
          path: '/workspace/e2e/auth.spec.ts',
          content: 'test("login", () => {})',
          command: 'npx playwright test',
          cwd: '/workspace',
        },
        {
          path: '/workspace/e2e/home.spec.ts',
          content: 'test("home", () => {})',
          command: 'npx playwright test',
          cwd: '/workspace',
        },
      ],
    }),
    run: async (spec, sources, revision) => {
      runCalls++
      if (spec.path === '/workspace/e2e/auth.spec.ts' && runCalls === 1) {
        return {
          spec: spec.path,
          revision,
          durationMs: 25,
          status: 'failed',
          failures: [
            {
              spec: spec.path,
              line: 10,
              error: 'Expected 200',
              locator: 'locator(".btn")',
              sourceFiles: [...sources],
            },
          ],
        }
      }
      return {
        spec: spec.path,
        revision,
        durationMs: 15,
        status: 'passed',
        failures: [],
      }
    },
  })
  const fbCheck1 = await fb.check()
  const fbFailingAfter1 = fb.failingSpecs()
  fb.changed(['/workspace/app/src/App.tsx'])
  const fbCheck2 = await fb.check({ failedOnly: true })
  const fbFailingAfter2 = fb.failingSpecs()

  const traceScript = aiTools.traceArtifactsScript()
  const traceScriptHash = createHash('sha256').update(traceScript).digest('hex')
  const sampleTraceLine =
    'TRACE ' +
    JSON.stringify({
      spec: 'e2e/auth.spec.ts',
      test: 'logs in',
      titlePath: ['e2e/auth.spec.ts', 'Auth', 'logs in'],
      line: 12,
      pageUrl: 'http://127.0.0.1:4173/login',
      error: 'TimeoutError: waiting for locator(".user-pic")',
      lead: {
        method: 'POST',
        path: '/api/users/login',
        status: 401,
        sent: '{"user":{"email":"a@b.com"}}',
        got: '{"errors":{"body":["invalid credentials"]}}',
        type: 'fetch',
      },
      requests: [
        {
          method: 'POST',
          path: '/api/users/login',
          status: 401,
          sent: '{"user":{"email":"a@b.com"}}',
          got: '{"errors":{"body":["invalid credentials"]}}',
          type: 'fetch',
        },
      ],
      console: ['[auth] Token refresh failed, logging out'],
      actions: [],
    })
  const parsedTraces = aiTools.parseTraceArtifacts(sampleTraceLine)
  const traceNote = aiTools.failureTraceNote(parsedTraces, 'local')
  const tracePreds = {
    staticAsset: aiTools.isStaticAssetRequest({
      method: 'GET',
      path: '/assets/app.js',
      status: 200,
      type: 'script',
    }),
    apiReq: aiTools.isStaticAssetRequest({
      method: 'GET',
      path: '/api/articles',
      status: 200,
      type: 'fetch',
    }),
    failed401: aiTools.failedRequest({ method: 'POST', path: '/api/login', status: 401 }),
    ok200: aiTools.failedRequest({ method: 'GET', path: '/api/articles', status: 200 }),
    unanswered: aiTools.unansweredRequest({
      method: 'GET',
      path: '/api/articles',
      status: 0,
      failure: 'net::ERR_ABORTED',
    }),
    credPath: aiTools.isCredentialExchangePath('/api/users/login'),
    nonCredPath: aiTools.isCredentialExchangePath('/api/articles'),
    recordsYes: aiTools.suiteRecordsTraces(
      "export default { use: { trace: 'retain-on-failure' } }",
    ),
    recordsNo: aiTools.suiteRecordsTraces("export default { use: { trace: 'off' } }"),
    noRetriesYes: aiTools.namesNoRetries('npx playwright test --retries=0'),
    noRetriesNo: aiTools.namesNoRetries('npx playwright test --retries=2'),
  }
  const diagTrace = await aiTools.diagnosisTraceCommand({
    command: 'npx playwright test e2e/auth.spec.ts',
    cwd: '/workspace',
    readFile: async () => "export default { use: { trace: 'off' } }",
    readDir: async () => [{ name: 'playwright.config.ts', type: 'file' }],
  })
  const countMismatch = aiTools.countMismatchSentence({
    expected: 2,
    received: 0,
    locator: '.article-preview',
    unreadable: 'no-snapshot',
  })

  process.stdout.write(
    JSON.stringify({
      withoutHd,
      targets,
      hasCfg,
      withCfg,
      runDir,
      scopedRerun,
      withEnv,
      resolvedSel,
      inTheWay,
      diagRun,
      timings,
      reportSummary,
      invalidReport,
      reportHelpers,
      feedbackSourceChecks,
      feedbackSpecs,
      fbCheck1,
      fbFailingAfter1,
      fbCheck2,
      fbFailingAfter2,
      traceScriptLen: traceScript.length,
      traceScriptHash,
      parsedTraces,
      traceNote,
      tracePreds,
      diagTrace,
      countMismatch,
    }),
  )
} else if (input.mode === 'utilities') {
  const sampleFailureLog = [
    'Running 6 tests using 1 worker',
    '  \u2718  1 [chromium] \u203a e2e/a.spec.ts:10:3 \u203a A \u203a test one (5.2s)',
    '  \u2718  2 [chromium] \u203a e2e/b.spec.ts:20:3 \u203a B \u203a test two (5.1s)',
    '  \u2718  3 [chromium] \u203a e2e/c.spec.ts:30:3 \u203a C \u203a test three (5.3s)',
    '',
    '  1) [chromium] \u203a e2e/a.spec.ts:10:3 \u203a A \u203a test one \u2500\u2500\u2500',
    '    TimeoutError: page.waitForSelector: Timeout 5000ms exceeded.',
    '    Call log:',
    '      - waiting for locator("nav a[href=\\"/\\"]") to be visible',
    '',
    '  2) [chromium] \u203a e2e/b.spec.ts:20:3 \u203a B \u203a test two \u2500\u2500\u2500',
    '    TimeoutError: page.waitForSelector: Timeout 5000ms exceeded.',
    '    Call log:',
    '      - waiting for locator("nav a[href=\\"/\\"]") to be visible',
    '',
    '  3) [chromium] \u203a e2e/c.spec.ts:30:3 \u203a C \u203a test three \u2500\u2500\u2500',
    '    TimeoutError: page.waitForSelector: Timeout 5000ms exceeded.',
    '    Call log:',
    '      - waiting for locator("nav a[href=\\"/\\"]") to be visible',
    '',
    '  3 failed',
  ].join('\n')

  const rep = aiTools.repeatingFailure(sampleFailureLog)
  const univ = aiTools.universalCause(sampleFailureLog, rep, 'npx playwright test')
  const early = aiTools.earlyReturnCause(rep, univ)
  const causes = aiTools.failuresByCause(sampleFailureLog, [])
  const causesNote = aiTools.failureCausesNote(sampleFailureLog, ['nonexistent excluded'], {
    command: 'npx playwright test --reporter=list',
    cwd: '/workspace',
    log: '/tmp/run.log',
  })
  const missingHdr = aiTools.missingHeaderNote(sampleFailureLog, [
    { where: 'e2e/a.spec.ts:10', items: [], landmarks: [], populated: true },
    { where: 'e2e/b.spec.ts:20', items: [], landmarks: [], populated: true },
    { where: 'e2e/c.spec.ts:30', items: [], landmarks: [], populated: true },
  ])
  const repNote = rep
    ? aiTools.repeatingFailureNote(rep, {
        taskId: 'mol-bg-1-abc',
        log: '/tmp/mol-bg-1-abc.log',
        stop: 'sh /tmp/mol-bg-1-abc.stop',
        universal: univ,
        run: { command: 'npx playwright test', cwd: '/workspace' },
      })
    : null

  const htmlDoc =
    '<!doctype html>\n<html>\n<head>\n  <title>Demo</title>\n  <style>\n    body { color: red; }\n    p { margin: 0; }\n  </style>\n</head>\n<body>\n  <main>Hello</main>\n</body>\n</html>'

  process.stdout.write(
    JSON.stringify({
      shellQuote: aiTools.shellQuote("it's ok"),
      stripControl: aiTools.stripControlChars('a\x00b\x07c\td\ne'),
      redactSecrets: aiTools.redactSecrets(
        'API_KEY=secret123\nauthor=alice\n{"password":"secret","auto":"current-password","jsonwebtoken":"9.0.2"}',
      ),
      redactInCode: aiTools.redactSecretsInCode(
        "export DATABASE_URL=postgres://u:p@h/db\nconst label = { passwordLabel: 'Show password' }\n",
      ),
      addedMask: {
        added: aiTools.addedRedactionMask("const x = '[REDACTED]'", "const x = 'real'"),
        unchanged: aiTools.addedRedactionMask("const x = '[REDACTED]'", "const x = '[REDACTED]'"),
      },
      printsOnlySource: {
        yes: aiTools.printsOnlySource('cat src/app.ts | head -20'),
        no: aiTools.printsOnlySource('cat .env'),
        ls: aiTools.printsOnlySource('ls src'),
      },
      isReadOnlyInspection: {
        ls: aiTools.isReadOnlyInspection('ls -la src | head -10'),
        grepRec: aiTools.isReadOnlyInspection('grep -rn foo src'),
      },
      isEnvFilePath: {
        dotEnv: aiTools.isEnvFilePath('/workspace/.env'),
        dotEnvLocal: aiTools.isEnvFilePath('/workspace/.env.local'),
        namedEnv: aiTools.isEnvFilePath('/workspace/prod.env'),
        ts: aiTools.isEnvFilePath('/workspace/env.ts'),
      },
      declaredBudget: aiTools.declaredBudgetSeconds('timeout 45 npm test', 90_000),
      withheld: {
        yes: aiTools.outputIsWithheldUntilExit('npm test | tail -20'),
        no: aiTools.outputIsWithheldUntilExit('npm test'),
      },
      redirectTarget: aiTools.outputRedirectTarget('npm test > /tmp/out.log 2>&1'),
      streaming: {
        plain: aiTools.streamingBackgroundCommand(
          'npx playwright test e2e/a.spec.ts',
          undefined,
          '/tmp/t.playwright.json',
        ),
        piped: aiTools.streamingBackgroundCommand('npx playwright test | grep FAIL | tail -20'),
        line: aiTools.streamingBackgroundCommand('npx playwright test --reporter=line'),
        doublePrinter: aiTools.streamingBackgroundCommand(
          'npx playwright test --reporter=list,line',
        ),
        listNoTest: aiTools.streamingBackgroundCommand('npx playwright test --list'),
      },
      withReport: aiTools.withPlaywrightRunReport(
        'npx playwright test --reporter=list',
        '/tmp/fg.playwright.json',
      ),
      suiteStmts: aiTools.suiteRunStatements('npx playwright test a.spec.ts && npx vitest run'),
      isSuite: aiTools.isSuiteRunCommand('npx vitest run'),
      repeatedSuite: aiTools.repeatedSuiteRunError('npx playwright test; npx playwright test'),
      budgetCmd: aiTools.suiteRunBudgetCommand('npx playwright test --timeout=60000', [
        '--timeout=15000',
        '--workers=1',
      ]),
      configCmd: aiTools.suiteRunConfigCommand('npx playwright test --config=old.ts', 'new.ts'),
      withoutSuiteTo: aiTools.withoutSuiteTimeout('timeout 120 npx playwright test'),
      isPw: {
        run: aiTools.isPlaywrightRunCommand('npx playwright test'),
        list: aiTools.isPlaywrightRunCommand('npx playwright test --list'),
      },
      stripFilters: aiTools.stripTrailingSuiteFilters('npx playwright test | grep FAIL | tail -10'),
      placement: aiTools.suiteRunPipelinePlacement('npx playwright test | tee out.log'),
      pipedAfter: aiTools.suiteRunPipedAfterRunner('npx playwright test | tee out.log'),
      priorityLaunch: aiTools.suiteRunPriorityLaunch('npx playwright test', 'bash /tmp/a.sh'),
      blocked: {
        env: aiTools.checkBlockedCommand('env'),
        proc: aiTools.checkBlockedCommand('cat /proc/self/environ'),
        mol: aiTools.checkBlockedCommand('cat < /etc/mol/env'),
        nodeEnv: aiTools.checkBlockedCommand('node -e "console.log(process.env)"'),
        allowedEnvCmd: aiTools.checkBlockedCommand('env NODE_ENV=test npm test'),
        allowedGrep: aiTools.checkBlockedCommand('grep -E "ENV|FOO" app.log'),
      },
      paths: {
        inside: aiTools.resolvePath('src/a.ts', '/workspace'),
        escape: aiTools.resolvePath('../../etc/passwd', '/workspace'),
        outsideTrue: aiTools.isOutsideRoot('/tmp/x', '/workspace'),
        outsideFalse: aiTools.isOutsideRoot('src/a.ts', '/workspace'),
        cdIntoTrue: aiTools.commandStartsWithCdInto('cd /tmp && ls', '/tmp', '/workspace'),
        cdIntoFalse: aiTools.commandStartsWithCdInto('(cd /tmp && ls)', '/tmp', '/workspace'),
      },
      globs: {
        valid: aiTools.isValidGlob('node_modules/@molecule/app-ui/[id]/*.tsx'),
        invalid: aiTools.isValidGlob('*.ts; rm -rf /'),
        expandOk: aiTools.expandBraceGlob('src/*.{ts,tsx}'),
        expandBad: aiTools.expandBraceGlob('*.{ts,$(id)}'),
        findName: aiTools.findPatternArgs('*.ts'),
        findPath: aiTools.findPatternArgs('src/**/App.tsx'),
        litPrefix: aiTools.literalDirPrefix(
          '@molecule/api-ai/dist/*.d.ts',
          '/workspace/node_modules',
        ),
        litScope: aiTools.literalDirPrefix('@molecule/app-*/*.json', '/workspace/node_modules'),
        litBare: aiTools.literalDirPrefix('helpers/*.ts', '/workspace'),
      },
      helpers: {
        isTimeout: aiTools.isCommandTimeout(new Error('deadline_exceeded')),
        timeoutErr: aiTools.searchTimeoutError(
          'find_files',
          '/workspace',
          '*.ts',
          10,
          'Narrow path.',
        ),
        pathErr: aiTools.pathArgError('', 'read_file'),
        emptyErr: aiTools.emptyCallError({}, 'edit_file'),
        dirHint: aiTools.directoryReadHint('EISDIR: illegal operation', '/workspace/src'),
      },
      slicing: {
        win: aiTools.sliceLines('a\nb\nc\nd\ne', { offset: 2, limit: 2 }),
        neg: aiTools.sliceLines('a\nb\nc\nd\ne', { offset: -2 }),
        serChars: aiTools.serializedChars('hello\n"world"'),
        linesWithin: aiTools.linesWithinSerialized('line1\nline2\nline3\nline4', 15),
        looksHtml: aiTools.looksLikeHtml(htmlDoc),
        outline: aiTools.htmlOutline(htmlDoc, 'index.html'),
        trunc: aiTools.truncate('abcdefghij', 5),
        truncMid: aiTools.truncateMiddle('HEAD_' + 'x'.repeat(500) + '_TAIL', 220),
      },
      failures: {
        blocks: aiTools.failureBlocks(sampleFailureLog),
        sliceCmd: aiTools.runningOutputSliceCommand('/tmp/a.log', '/tmp/own.log'),
        causeCmd: aiTools.runningCauseCommand('/tmp/a.log'),
        readCmd: aiTools.runningLogReadCommand('/tmp/a.log'),
        parsedRead: aiTools.parseRunningLogRead('42\nhello world\n'),
        rep,
        inlineBodies: aiTools.logShowsInlineFailureBodies(sampleFailureLog),
        specFiles: aiTools.specFilesSelected(
          'npx playwright test --workers=1 e2e/a.spec.ts e2e/b.spec.ts:10',
        ),
        univ,
        early,
        matchingExcl: aiTools.matchingExcludedTitles('Comments \u203a should require login', [
          'Should Require Login',
        ]),
        causes,
        landmarkNav: aiTools.requiredLandmark('nav a[href="/"]'),
        landmarkHdr: aiTools.requiredLandmark('header .logo'),
        missingHdr,
        causesNote,
        rerun: aiTools.rerunOfRunningSuite({ command: 'npx playwright test', cwd: '/workspace' }, [
          'e2e/a.spec.ts:10',
        ]),
        repNote,
      },
      edits: {
        fuzzy: aiTools.whitespaceTolerantReplace(
          '  const a = 1;\n  const b = 2;\n',
          'const a=1;\nconst b=2;',
          '  const a = 10;\n  const b = 20;',
        ),
        sameMod: aiTools.sameModuleNote('/workspace/src/auth.ts', 'MOL_SAME_MODULE ["auth.tsx"]\n'),
        parseJs: aiTools.parseCheckCommand('/workspace/a.mjs'),
        parseJson: aiTools.parseCheckCommand('/workspace/a.json'),
        parseTs: aiTools.parseCheckCommand('/workspace/a.tsx'),
        parseProblemOk: aiTools.parseCheckProblem({ stdout: '', stderr: '', exitCode: 0 }),
        parseProblemErr: aiTools.parseCheckProblem({
          stdout: '',
          stderr: '1:5: Unexpected token',
          exitCode: 1,
        }),
        parseProblemMissing: aiTools.parseCheckProblem({
          stdout: '',
          stderr: "Cannot find module 'esbuild'",
          exitCode: 1,
        }),
        fused: aiTools.fusedLine('const a = 1;const b = 2;\n', 'const a = 1;'),
      },
    }),
  )
} else if (input.mode === 'tools_e2e') {
  const dir = makeTempDir()
  try {
    mkdirSync(join(dir, 'src'), { recursive: true })
    mkdirSync(join(dir, '.agents/skills/demo'), { recursive: true })
    mkdirSync(join(dir, 'node_modules/@molecule/api-ai/dist'), { recursive: true })
    writeFileSync(
      join(dir, 'src/hello.ts'),
      'export const greet = (name: string) => `Hello ${name}`\nexport const count = 1\n',
    )
    writeFileSync(join(dir, 'src/empty.txt'), '')
    writeFileSync(
      join(dir, 'src/pixel.png'),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    )
    writeFileSync(join(dir, '.env'), 'API_KEY=supersecret999\nPUBLIC_NAME=demo\n')
    writeFileSync(join(dir, '.agents/skills/demo/SKILL.md'), '# Demo Skill\nUse clean code.\n')
    writeFileSync(
      join(dir, 'node_modules/@molecule/api-ai/package.json'),
      '{"name":"@molecule/api-ai","version":"1.0.0"}',
    )
    writeFileSync(
      join(dir, 'node_modules/@molecule/api-ai/dist/index.d.ts'),
      'export declare function chat(): void;\n',
    )
    const bigHtml =
      '<!doctype html>\n<html>\n<head>\n  <title>Big</title>\n</head>\n<body>\n' +
      '  <p>line</p>\n'.repeat(1600) +
      '</body>\n</html>\n'
    writeFileSync(join(dir, 'index.html'), bigHtml)

    const backend = aiTools.createLocalBackend(dir)
    const diffs = []
    const changes = []
    const tools = aiTools.buildTools(backend, {
      pathGuards: true,
      symlinkGuards: false,
      redactSecrets: true,
      blockDangerousCommands: true,
      blockCommand: (cmd) => (cmd.includes('FORBIDDEN_CMD') ? 'Custom blocked command' : null),
      outlineLargeHtml: () => true,
      onFileDiff: (e) =>
        diffs.push({ path: e.path.slice(dir.length), hadOld: e.oldContent !== null }),
      onFileChange: (e) => changes.push({ type: e.type, path: e.path.slice(dir.length) }),
    })
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]))
    const normPaths = (val) => JSON.parse(JSON.stringify(val).split(dir).join('<ROOT>'))

    const listRoot = normPaths(await byName.list_files.execute({ path: '' }))
    const listMissing = normPaths(await byName.list_files.execute({ path: 'src/nope' }))
    const listOutside = normPaths(await byName.list_files.execute({ path: '/etc' }))
    const listMolCatalog = normPaths(
      await byName.list_files.execute({ path: 'node_modules/@molecule' }),
    )

    const readTs = normPaths(await byName.read_file.execute({ path: 'src/hello.ts' }))
    const readEnv = normPaths(await byName.read_file.execute({ path: '.env' }))
    const readEmpty = normPaths(await byName.read_file.execute({ path: 'src/empty.txt' }))
    const readBinary = normPaths(await byName.read_file.execute({ path: 'src/pixel.png' }))
    const readDir = normPaths(await byName.read_file.execute({ path: 'src' }))
    const readMissing = normPaths(await byName.read_file.execute({ path: 'src/missing.ts' }))
    const readMolMissing = normPaths(
      await byName.read_file.execute({ path: 'node_modules/@molecule/api-ai/NOPE.md' }),
    )
    const readDist = normPaths(
      await byName.read_file.execute({ path: 'node_modules/@molecule/api-ai/dist/index.d.ts' }),
    )
    const readHtmlOutline = normPaths(await byName.read_file.execute({ path: 'index.html' }))
    const readBatch = normPaths(
      await byName.read_file.execute({ paths: ['src/hello.ts', 'src/empty.txt'] }),
    )
    const readWin1 = normPaths(
      await byName.read_file.execute({ path: 'src/hello.ts', offset: 1, limit: 1 }),
    )
    const readWin2 = normPaths(
      await byName.read_file.execute({ path: 'src/hello.ts', offset: 2, limit: 1 }),
    )

    const writeNew = normPaths(
      await byName.write_file.execute({ path: 'src/created.json', content: '{"ok":true}\n' }),
    )
    const writeBadJson = normPaths(
      await byName.write_file.execute({ path: 'src/broken.json', content: '{bad json' }),
    )
    const writeMaskRefused = normPaths(
      await byName.write_file.execute({
        path: 'src/mask.ts',
        content: "export const k = '[REDACTED]'\n",
      }),
    )
    const writeMaskAllowed = normPaths(
      await byName.write_file.execute({
        path: 'src/mask.ts',
        content: "export const k = '[REDACTED]'\n",
        intentional_redaction_placeholder: true,
      }),
    )
    const writeNodeModules = normPaths(
      await byName.write_file.execute({
        path: 'node_modules/@molecule/api-ai/dist/index.d.ts',
        content: 'hack',
      }),
    )

    const editSingle = normPaths(
      await byName.edit_file.execute({
        path: 'src/hello.ts',
        old_string: 'count = 1',
        new_string: 'count = 2',
      }),
    )
    const editMixed = normPaths(
      await byName.edit_file.execute({
        path: 'src/hello.ts',
        old_string: 'a',
        new_string: 'b',
        replacements: [{ old_string: 'x', new_string: 'y' }],
      }),
    )
    const editFuzzy = normPaths(
      await byName.edit_file.execute({
        path: 'src/hello.ts',
        old_string: 'export const count=2',
        new_string: 'export const count = 3',
      }),
    )
    const editAlready = normPaths(
      await byName.edit_file.execute({
        path: 'src/hello.ts',
        old_string: 'export const nonexistent_old_val = 999',
        new_string: 'export const greet = (name: string) => `Hello ${name}`',
      }),
    )
    const editBoundarySkip = normPaths(
      await byName.edit_file.execute({
        path: 'src/hello.ts',
        old_string: 'export const greet = (name: string) => `Hello ${name}`\n',
        new_string: 'export const greet = (name: string) => `Hello ${name}`',
      }),
    )
    const editIdentical = normPaths(
      await byName.edit_file.execute({
        path: 'src/hello.ts',
        old_string: 'count = 3',
        new_string: 'count = 3',
      }),
    )

    const searchOk = normPaths(
      await byName.search_files.execute({ pattern: 'count = 3', path: 'src' }),
    )
    const searchBadGlob = normPaths(
      await byName.search_files.execute({ pattern: 'count', include: '*.ts;id' }),
    )
    const findOk = normPaths(
      await byName.find_files.execute({ pattern: '*.{ts,json}', path: 'src' }),
    )
    const findMissingPattern = normPaths(await byName.find_files.execute({ pattern: '' }))

    const mkDir = normPaths(await byName.create_directory.execute({ path: 'src/sub' }))
    const renFile = normPaths(
      await byName.rename_file.execute({
        old_path: 'src/created.json',
        new_path: 'src/sub/moved.json',
      }),
    )
    const delFile = normPaths(await byName.delete_file.execute({ path: 'src/broken.json' }))

    const execOk = normPaths(await byName.exec_command.execute({ cmd: 'echo hello-tools' }))
    const execMissing = normPaths(await byName.exec_command.execute({}))
    const execBlockedEnv = normPaths(await byName.exec_command.execute({ command: 'env' }))
    const execBlockedCustom = normPaths(
      await byName.exec_command.execute({ command: 'echo FORBIDDEN_CMD' }),
    )
    const execCwdOut = normPaths(await byName.exec_command.execute({ command: 'ls', cwd: '/tmp' }))
    const execCwdCd = normPaths(
      await byName.exec_command.execute({ command: 'cd /tmp && pwd', cwd: '/tmp' }),
    )
    const execFgServer = normPaths(
      await byName.exec_command.execute({ command: 'npx vite preview --port 4173' }),
    )
    const bgStart = await byName.exec_command.execute({
      command: 'echo bg-hello',
      run_in_background: true,
    })
    const bgStopCmd = await aiTools.taskStopCommand(backend, bgStart.taskId)
    const bgWait = await byName.wait_for_task.execute({ taskId: bgStart.taskId, timeout: 10_000 })
    const waitBadId = normPaths(await byName.wait_for_task.execute({ taskId: 'bad-id' }))

    const missingRunReport = await aiTools.readPlaywrightRunReport(
      backend,
      join(dir, 'nope.playwright.json'),
      aiTools.redactSecrets,
    )
    const sbExecCalls = []
    const sbBackend = aiTools.createSandboxBackend(
      {
        readFile: async (p) => `sb:${p}`,
        writeFile: async () => {},
        deleteFile: async () => {},
        readDir: async () => [{ name: 'a.ts', type: 'file' }],
        exec: async (cmd, opts) => {
          sbExecCalls.push({ cmd, opts })
          return { stdout: 'sb-out', stderr: '', exitCode: 0 }
        },
      },
      '/workspace',
    )
    const sbRead = await sbBackend.readFile('/workspace/x.ts')
    const sbRun = await sbBackend.run('echo hi', { cwd: '/workspace/app', budgetMs: 5000 })

    const planEmpty = normPaths(await byName.save_plan.execute({ name: 'test', content: '' }))
    const planProse = normPaths(
      await byName.save_plan.execute({ name: 'test', content: 'Just some prose.' }),
    )
    const planOk = normPaths(
      await byName.save_plan.execute({ name: 'My Plan', body: '# Plan\n- [ ] Step 1\n' }),
    )

    const skillByName = normPaths(await byName.load_skill.execute({ name: 'demo' }))
    const skillMissing = normPaths(await byName.load_skill.execute({ name: 'missing-skill' }))

    const filteredTools = aiTools
      .buildTools(backend, { include: ['read_file', 'write_file'], exclude: ['write_file'] })
      .map((t) => t.name)

    const staticExports = {
      supportsBackgroundScriptPreparation: aiTools.supportsBackgroundScriptPreparation,
      BACKGROUND_SCRIPT_SHELL: aiTools.BACKGROUND_SCRIPT_SHELL,
      SPLIT_WORK_ADVICE: aiTools.SPLIT_WORK_ADVICE,
      SUITE_OVER_BUDGET_ADVICE: aiTools.SUITE_OVER_BUDGET_ADVICE,
      taskStopFile: aiTools.taskStopFile('mol-bg-1-abc'),
      taskStopScript: aiTools.taskStopScript('mol-bg-1-abc'),
      distNoteDts: aiTools.moleculeDistReadNote(
        '/workspace/node_modules/@molecule/api-ai/dist/index.d.ts',
      ),
      distNoteJs: aiTools.moleculeDistReadNote(
        '/workspace/node_modules/@molecule/api-ai/dist/index.js',
      ),
      regLogNull: aiTools.registeredTaskLogCommand('not-a-task'),
      regLogValid: aiTools.registeredTaskLogCommand('mol-bg-1-abc'),
      installedRefusal: await aiTools.installedPackageWriteRefusal(
        '/workspace/node_modules/@molecule/api-ai/dist/a.js',
      ),
      scratchAllowed: await aiTools.installedPackageWriteRefusal(
        '/workspace/.mol-scratch/node_modules/a/b.js',
      ),
    }

    process.stdout.write(
      JSON.stringify({
        toolNames: tools.map((t) => t.name),
        filteredTools,
        listRoot,
        listMissing,
        listOutside,
        listMolCatalog,
        readTs,
        readEnv,
        readEmpty,
        readBinary,
        readDir,
        readMissing,
        readMolMissing,
        readDist,
        readHtmlOutline,
        readBatch,
        readWin1,
        readWin2,
        writeNew,
        writeBadJson: {
          ...writeBadJson,
          syntaxErrorHead: writeBadJson.syntaxError?.split('\n')[0] ?? null,
        },
        writeMaskRefused,
        writeMaskAllowed,
        writeNodeModules,
        editSingle,
        editMixed,
        editFuzzy,
        editAlready,
        editBoundarySkip,
        editIdentical,
        searchOk,
        searchBadGlob,
        findOk: { ...findOk, files: [...findOk.files].sort() },
        findMissingPattern,
        mkDir,
        renFile,
        delFile,
        execOk,
        execMissing,
        execBlockedEnv,
        execBlockedCustom,
        execCwdOut,
        execCwdCd: { exitCode: execCwdCd.exitCode, stdout: execCwdCd.stdout?.trim() },
        execFgServer,
        bgTask: {
          hasTaskId: /^mol-bg-[a-z0-9]+-[a-z0-9]+$/.test(bgStart.taskId),
          stopIsScript: bgStopCmd === `sh /tmp/${bgStart.taskId}.stop`,
          status: bgWait.status,
          exitCode: bgWait.exitCode,
          stdout: bgWait.stdout?.trim(),
        },
        waitBadId,
        missingRunReport: {
          status: missingRunReport.status,
          stats: missingRunReport.stats,
          failures: missingRunReport.failures,
          omittedFailures: missingRunReport.omittedFailures,
        },
        sbRead,
        sbRun,
        sbExecCmd: sbExecCalls[0]?.cmd ?? null,
        planEmpty,
        planProse,
        planOk: {
          ok: planOk.ok,
          name: planOk.name,
          hasPath: planOk.path?.includes('.agents/plans/01-my-plan-'),
        },
        skillByName,
        skillMissing,
        diffs,
        changes,
        staticExports,
      }),
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
} else {
  throw new Error(`Unknown mode: ${input.mode}`)
}
