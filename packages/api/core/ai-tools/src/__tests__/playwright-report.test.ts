/**
 * The bounded record built from Playwright's OWN machine report (../playwright-report.ts).
 *
 * Every shape below that claims to be runner data comes from a genuine run: the helper writes a
 * tiny spec with no `page`/`browser` fixture and runs the workspace's installed Playwright with
 * `--reporter=list,json` and `PLAYWRIGHT_JSON_OUTPUT_FILE`, exactly as the tool wires it. The
 * malformed controls are the honest other half — absent, truncated, empty and wrongly shaped files
 * must never be read as a clean run.
 *
 * Without the module these tests exist for, none of this is available: the tool would carry only
 * the runner's printed log, and a reader would go on reconstructing identities from it.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { feedbackReporterSource, nativeCheckObservations } from '../playwright-feedback-reporter.js'
import {
  commandWritesReportTo,
  createPlaywrightCheckAnnotation,
  deriveCheckObservationOutcome,
  MAX_REPORTED_FAILURES,
  parsePlaywrightCheckAnnotations,
  PLAYWRIGHT_REPORT_ENV,
  playwrightReportPathFor,
  type PlaywrightReportTest,
  type PlaywrightRunReport,
  reportCarriesIdentities,
  reportTestArtifactDir,
  reportTestAttachmentPaths,
  summarizePlaywrightReport,
} from '../playwright-report.js'
import { installedPlaywright, runTinyPlaywright } from './fixtures/playwright-run.js'

/** The installed Playwright, or null on a machine without one (the genuine-run tests skip then). */
const playwright = installedPlaywright()

/** Both failures in one spec, at distinct declarations. */
const TWO_FAILURES = `
test('first failure', () => {
  expect(1 + 1).toBe(3)
})

test('second failure', () => {
  expect('a').toBe('b')
})
`

/** One test that fails on both attempts, so the record carries a real retry. */
const RETRIED_FAILURE = `
test('subtracts', () => {
  expect(2 - 1).toBe(3)
})
`

/** One passing test that needs no browser. */
const PASSES = `
test('adds', () => {
  expect(1 + 1).toBe(2)
})
`

/** Every identity → artifact directory pair a record names. */
function identityDirs(report: PlaywrightRunReport): Map<string, string | null> {
  const out = new Map<string, string | null>()
  for (const failure of report.failures)
    out.set(`${failure.file}:${failure.line}`, reportTestArtifactDir(failure))
  return out
}

describe('summarizePlaywrightReport, from a genuine runner report', () => {
  it.skipIf(playwright === null)(
    'reads a green run as complete, with no failures listed',
    () => {
      const run = runTinyPlaywright(PASSES)
      if (run === null) throw new Error('Playwright disappeared mid-test')
      try {
        expect(run.exitCode).toBe(0)
        const report = summarizePlaywrightReport(run.report, { path: run.reportPath })
        expect(report.status).toBe('complete')
        expect(report.stats).not.toBeNull()
        expect(report.stats?.expected).toBe(1)
        expect(report.stats?.unexpected).toBe(0)
        expect(report.failures).toEqual([])
        expect(report.omittedFailures).toBe(0)
      } finally {
        run.cleanup()
      }
    },
    60_000,
  )

  it.skipIf(playwright === null)(
    'binds a retried failure to the attempt that failed, with its own attachment path',
    () => {
      const run = runTinyPlaywright(RETRIED_FAILURE, { retries: 1 })
      if (run === null) throw new Error('Playwright disappeared mid-test')
      try {
        expect(run.exitCode).toBe(1)
        const report = summarizePlaywrightReport(run.report, { path: run.reportPath })
        expect(report.status).toBe('complete')
        expect(report.stats?.unexpected).toBe(1)
        expect(report.failures).toHaveLength(1)
        const failure = report.failures[0]
        expect(failure).toBeDefined()
        if (failure === undefined) return
        expect(failure.title).toBe('subtracts')
        // The title path is the test's own describe chain and title — the report's top-level entry
        // is the FILE suite, whose title is the path `file` already carries.
        expect(failure.titlePath).toEqual(['subtracts'])
        expect(failure.file).toBe('tiny.spec.js')
        expect(failure.line).toBeGreaterThan(0)
        // The runner retried it once and it failed both times: the record keeps the LAST failing
        // attempt, which is the one the run ended on.
        expect(failure.attempts).toBe(2)
        expect(failure.retry).toBe(1)
        // A terminal-coloured `expect` diff: stripped, never handed on as `[2m` fragments.
        expect(failure.error).toContain('Expected')
        expect(failure.error).toContain('Received')
        expect(failure.error).not.toContain('\u001B')
        // The runner saved an artifact for THAT attempt, and the record points at it.
        const attachment = failure.attachments[0]
        expect(attachment?.name).toBe('error-context')
        expect(attachment?.path.endsWith('-retry1/error-context.md')).toBe(true)
        const artifactDir = reportTestArtifactDir(failure)
        expect(artifactDir).not.toBeNull()
        expect(artifactDir?.endsWith('tiny-subtracts-retry1')).toBe(true)
        expect(existsSync(artifactDir ?? '')).toBe(true)
      } finally {
        run.cleanup()
      }
    },
    60_000,
  )

  it.skipIf(playwright === null)(
    'keeps two failures in one spec apart, whatever order the report lists them in',
    () => {
      const run = runTinyPlaywright(TWO_FAILURES)
      if (run === null) throw new Error('Playwright disappeared mid-test')
      try {
        const report = summarizePlaywrightReport(run.report, { path: run.reportPath })
        expect(report.status).toBe('complete')
        expect(report.failures).toHaveLength(2)
        const dirs = identityDirs(report)
        expect(dirs.size).toBe(2)
        const [one, other] = [...dirs.entries()]
        expect(one[1]).not.toBe(other[1])
        // A report whose specs are listed in another order is the SAME record: the identity owns
        // the directory, not the position it happens to sit at.
        const parsed = JSON.parse(run.report) as {
          suites: Array<{ specs: unknown[] }>
        }
        for (const suite of parsed.suites) suite.specs.reverse()
        const reversed = summarizePlaywrightReport(JSON.stringify(parsed), {
          path: run.reportPath,
        })
        expect(identityDirs(reversed)).toEqual(dirs)
      } finally {
        run.cleanup()
      }
    },
    60_000,
  )
})

describe('summarizePlaywrightReport, against records that are not a whole run', () => {
  const path = '/tmp/mol-pw-malformed.playwright.json'

  it('reports a missing file as missing, never as a clean run', () => {
    // The tool's own reader turns a readFile rejection into this record; the module's contract is
    // that absence is a status, not an empty failure list to be read as success.
    const missing: PlaywrightRunReport = {
      status: 'missing',
      path,
      reason: 'the run left no report at this path',
      stats: null,
      failures: [],
      omittedFailures: 0,
    }
    expect(reportCarriesIdentities(missing.status)).toBe(false)
    expect(missing.stats).toBeNull()
  })

  it('reports an empty file and truncated JSON as malformed', () => {
    for (const text of ['', '   \n', '{"stats":', 'not json at all']) {
      const report = summarizePlaywrightReport(text, { path })
      expect(report.status, text).toBe('malformed')
      expect(report.stats).toBeNull()
      expect(report.failures).toEqual([])
      expect(reportCarriesIdentities(report.status)).toBe(false)
    }
  })

  it('reports a JSON document that is not a report as malformed', () => {
    for (const text of ['[]', '"text"', 'null', '42']) {
      expect(summarizePlaywrightReport(text, { path }).status, text).toBe('malformed')
    }
  })

  it('reports a stat-less or suite-less document as partial, never complete', () => {
    const noSuites = JSON.stringify({
      stats: { expected: 1, skipped: 0, unexpected: 0, flaky: 0, duration: 10 },
    })
    const noStats = JSON.stringify({ suites: [], errors: [] })
    const withErrors = JSON.stringify({
      stats: { expected: 1, skipped: 0, unexpected: 1, flaky: 0, duration: 10 },
      suites: [{ title: '', specs: [] }],
      errors: ['a worker crashed'],
    })
    for (const text of [noSuites, noStats, withErrors]) {
      const report = summarizePlaywrightReport(text, { path })
      expect(report.status, text).toBe('partial')
      expect(reportCarriesIdentities(report.status)).toBe(true)
    }
    expect(summarizePlaywrightReport(withErrors, { path }).reason).toContain('1 error')
  })

  it('never turns an unreadable count into zero failures', () => {
    const text = JSON.stringify({ stats: { skipped: 0 }, suites: [] })
    const report = summarizePlaywrightReport(text, { path })
    expect(report.stats).toBeNull()
    expect(report.status).toBe('partial')
  })

  it('refuses to summarize a report past the size bound and keeps its path', () => {
    const report = summarizePlaywrightReport('x'.repeat(8_000_001), { path })
    expect(report.status).toBe('partial')
    expect(report.path).toBe(path)
    expect(report.reason).toContain('not summarized')
  })
})

describe('the record is bounded and redacted', () => {
  /** A report in the runner's own shape, with `count` distinct failing tests. */
  function reportWith(count: number, message = 'boom'): string {
    return JSON.stringify({
      stats: { expected: 0, skipped: 0, unexpected: count, flaky: 0, duration: 1 },
      suites: [
        {
          title: '',
          suites: [
            {
              title: 'group',
              specs: Array.from({ length: count }, (_, index) => ({
                title: `test ${index}`,
                ok: false,
                file: 'e2e/a.spec.ts',
                line: 10 + index,
                column: 1,
                id: `id-${index}`,
                tests: [
                  {
                    projectName: 'chromium',
                    status: 'unexpected',
                    results: [
                      {
                        status: 'failed',
                        retry: 0,
                        duration: 1,
                        error: { message },
                        errors: [{ message }],
                        attachments: [
                          {
                            name: 'trace',
                            contentType: 'application/zip',
                            path: `/workspace/app/test-results/a-${index}/trace.zip`,
                          },
                          {
                            name: 'screenshot',
                            contentType: 'image/png',
                            path: `/workspace/app/test-results/a-${index}/test-failed-1.png`,
                          },
                        ],
                      },
                    ],
                  },
                ],
              })),
            },
          ],
        },
      ],
      errors: [],
    })
  }

  it('lists a bounded number of failures and counts the rest', () => {
    const report = summarizePlaywrightReport(reportWith(MAX_REPORTED_FAILURES + 3), {
      path: '/tmp/x.json',
    })
    expect(report.failures).toHaveLength(MAX_REPORTED_FAILURES)
    expect(report.omittedFailures).toBe(3)
    expect(report.failures[0]?.titlePath).toEqual(['group', 'test 0'])
    // The bound is this module's cap, not a damaged tree: the stats name every failure the full
    // list held, and the record still says complete with the rest counted explicitly.
    expect(report.status).toBe('complete')
  })

  it('reconciles the runner’s tally with its own tree, never calling a short tree complete', () => {
    const short = JSON.stringify({
      stats: { expected: 0, skipped: 0, unexpected: 2, flaky: 0, duration: 1 },
      suites: [
        {
          title: 'e2e/a.spec.ts',
          specs: [
            {
              title: 'one',
              ok: false,
              file: 'e2e/a.spec.ts',
              line: 1,
              column: 1,
              tests: [
                {
                  projectName: 'chromium',
                  status: 'unexpected',
                  results: [{ status: 'failed', retry: 0, duration: 1, attachments: [] }],
                },
              ],
            },
          ],
        },
      ],
      errors: [],
    })
    const report = summarizePlaywrightReport(short, { path: '/tmp/x.json' })
    expect(report.stats?.unexpected).toBe(2)
    expect(report.failures).toHaveLength(1)
    expect(report.status).toBe('partial')
    expect(report.reason).toContain('lists 1')
  })

  it('stays total on a damaged record’s attachments, never throwing or inventing a path', () => {
    // A record read back from a transcript can be damaged. The reader answers "no artifact" — the
    // caller decides that damage means no ownership claim; nothing here may throw.
    const damaged = [
      null,
      { attachments: null },
      { attachments: [null] },
      { attachments: [{ name: 'trace' }] },
      { attachments: [{ path: '' }] },
      { attachments: 'trace.zip' },
    ] as unknown as PlaywrightReportTest[]
    for (const test of damaged) {
      expect(reportTestAttachmentPaths(test)).toEqual([])
      expect(reportTestArtifactDir(test)).toBeNull()
    }
  })

  it('keeps `trace` first on a test that saved several artifacts', () => {
    const report = summarizePlaywrightReport(reportWith(1), { path: '/tmp/x.json' })
    const failure = report.failures[0]
    expect(failure?.attachments.map((one) => one.name)).toEqual(['trace', 'screenshot'])
    expect(failure === undefined ? null : reportTestArtifactDir(failure)).toBe(
      '/workspace/app/test-results/a-0',
    )
  })

  it('runs error text through the consumer redactor', () => {
    const report = summarizePlaywrightReport(
      reportWith(1, 'request failed with Bearer sk-live-abcdef0123456789'),
      { path: '/tmp/x.json', sanitize: (text) => text.replace(/sk-live-[a-z0-9]+/g, '[redacted]') },
    )
    expect(report.failures[0]?.error).toBe('request failed with Bearer [redacted]')
  })
})

describe('the report path the tool wires', () => {
  it('is the task id derived, beside its log', () => {
    expect(playwrightReportPathFor('mol-bg-mabc-123')).toBe('/tmp/mol-bg-mabc-123.playwright.json')
  })

  it('is recognized only when the command sets exactly that path', () => {
    const path = playwrightReportPathFor('mol-bg-mabc-123')
    expect(
      commandWritesReportTo(`export ${PLAYWRIGHT_REPORT_ENV}=${path}; npx playwright test`, path),
    ).toBe(true)
    expect(
      commandWritesReportTo(`export ${PLAYWRIGHT_REPORT_ENV}='${path}'; npx playwright test`, path),
    ).toBe(true)
    expect(commandWritesReportTo(`export ${PLAYWRIGHT_REPORT_ENV}=/tmp/other; x`, path)).toBe(false)
    expect(commandWritesReportTo('npx playwright test', path)).toBe(false)
    // A prefix of the path is not the path.
    expect(commandWritesReportTo(`export ${PLAYWRIGHT_REPORT_ENV}=${path}.bak; x`, path)).toBe(
      false,
    )
  })
})

describe('structured check observations from Playwright annotations', () => {
  it('derives outcomes strictly from TestResult.status and never trusts passed on failed or skipped tests', () => {
    expect(
      deriveCheckObservationOutcome({
        resultStatus: 'passed',
        expectedStatus: 'passed',
        testStatus: 'expected',
      }),
    ).toBe('passed')
    expect(
      deriveCheckObservationOutcome({
        resultStatus: 'passed',
        expectedStatus: 'passed',
        testStatus: 'expected',
        reportedOutcome: 'failed',
      }),
    ).toBe('failed')
    expect(
      deriveCheckObservationOutcome({
        resultStatus: 'failed',
        expectedStatus: 'passed',
        testStatus: 'unexpected',
        reportedOutcome: 'passed',
      }),
    ).toBe('failed')
    expect(
      deriveCheckObservationOutcome({
        resultStatus: 'timedOut',
        expectedStatus: 'passed',
        testStatus: 'unexpected',
        reportedOutcome: 'passed',
      }),
    ).toBe('failed')
    expect(
      deriveCheckObservationOutcome({
        resultStatus: 'interrupted',
        expectedStatus: 'passed',
        reportedOutcome: 'passed',
      }),
    ).toBe('failed')
    expect(
      deriveCheckObservationOutcome({
        resultStatus: 'failed',
        expectedStatus: 'failed',
        testStatus: 'expected',
        reportedOutcome: 'passed',
      }),
    ).toBe('failed')
    expect(
      deriveCheckObservationOutcome({
        resultStatus: 'passed',
        expectedStatus: 'failed',
        testStatus: 'unexpected',
        reportedOutcome: 'passed',
      }),
    ).toBe('failed')
    expect(
      deriveCheckObservationOutcome({
        resultStatus: 'skipped',
        expectedStatus: 'skipped',
        testStatus: 'skipped',
        reportedOutcome: 'passed',
      }),
    ).toBe('skipped')
  })

  it('parses mol-check and check-observation annotations, redacts secrets, and ignores malformed entries', () => {
    const observations = parsePlaywrightCheckAnnotations(
      [
        createPlaywrightCheckAnnotation({
          checkId: 1,
          measured: 0,
          assertion: 'horizontalOverflowPx <= 1',
          outcome: 'passed',
        }),
        {
          type: 'check-observation',
          description: JSON.stringify({
            checkId: 'CHECK 2',
            measured: false,
            assertion: 'hasInlineStyle === false',
          }),
        },
        {
          type: 'mol-check',
          description: JSON.stringify({
            checkId: 'secret-check',
            measured: 'token sk-live-secret999',
            assertion: 'redacts \u001b[31msecret\u001b[39m',
          }),
        },
        { type: 'skip', description: 'ignored non-check annotation' },
        { type: 'mol-check', description: '{not-json' },
        {
          type: 'mol-check',
          description: JSON.stringify({ checkId: '', measured: 1, assertion: 'x' }),
        },
        {
          type: 'mol-check',
          description: JSON.stringify({ checkId: '3', measured: '', assertion: 'x' }),
        },
        {
          type: 'mol-check',
          description: JSON.stringify({ checkId: '4', measured: {}, assertion: 'x' }),
        },
        {
          type: 'mol-check',
          description: JSON.stringify({ checkId: '5', measured: 1, assertion: '   ' }),
        },
      ],
      {
        testId: 'spec-1',
        resultStatus: 'passed',
        expectedStatus: 'passed',
        sanitize: (text) => text.replace(/sk-live-[a-z0-9]+/g, '[redacted]'),
      },
    )

    expect(observations).toEqual([
      {
        checkId: '1',
        testId: 'spec-1',
        measured: 0,
        assertion: 'horizontalOverflowPx <= 1',
        outcome: 'passed',
      },
      {
        checkId: 'CHECK 2',
        testId: 'spec-1',
        measured: false,
        assertion: 'hasInlineStyle === false',
        outcome: 'passed',
      },
      {
        checkId: 'secret-check',
        testId: 'spec-1',
        measured: 'token [redacted]',
        assertion: 'redacts secret',
        outcome: 'passed',
      },
    ])
  })

  it('captures passed observations and prevents failed or skipped tests from passing in summarizePlaywrightReport and nativeCheckObservations', () => {
    const jsonReport = JSON.stringify({
      stats: { expected: 2, skipped: 1, unexpected: 1, flaky: 1, duration: 40 },
      suites: [
        {
          title: 'e2e/checks.spec.ts',
          specs: [
            {
              id: 'test-pass',
              title: 'passes with two checks',
              file: 'e2e/checks.spec.ts',
              line: 5,
              column: 1,
              tests: [
                {
                  projectName: 'chromium',
                  expectedStatus: 'passed',
                  status: 'expected',
                  results: [
                    {
                      status: 'passed',
                      retry: 0,
                      duration: 10,
                      attachments: [],
                      annotations: [
                        createPlaywrightCheckAnnotation({
                          checkId: '1',
                          measured: 576,
                          assertion: 'proseWidthPx >= 240',
                          outcome: 'passed',
                        }),
                        {
                          type: 'check-observation',
                          description: JSON.stringify({
                            checkId: '2',
                            measured: '0px',
                            assertion: 'overflow <= 1px',
                          }),
                        },
                      ],
                    },
                  ],
                },
              ],
            },
            {
              id: 'test-fail',
              title: 'claims passed before failing',
              file: 'e2e/checks.spec.ts',
              line: 20,
              column: 1,
              tests: [
                {
                  projectName: 'chromium',
                  expectedStatus: 'passed',
                  status: 'unexpected',
                  results: [
                    {
                      status: 'failed',
                      retry: 0,
                      duration: 10,
                      error: { message: 'expect failed' },
                      errors: [{ message: 'expect failed' }],
                      attachments: [],
                      annotations: [
                        createPlaywrightCheckAnnotation({
                          checkId: '3',
                          measured: 90,
                          assertion: 'proseWidthPx >= 240',
                          outcome: 'passed',
                        }),
                      ],
                    },
                  ],
                },
              ],
            },
            {
              id: 'test-skip',
              title: 'skipped test with static annotation',
              file: 'e2e/checks.spec.ts',
              line: 35,
              column: 1,
              tests: [
                {
                  projectName: 'chromium',
                  expectedStatus: 'skipped',
                  status: 'skipped',
                  annotations: [
                    createPlaywrightCheckAnnotation({
                      checkId: '4',
                      measured: true,
                      assertion: 'should not pass when skipped',
                      outcome: 'passed',
                    }),
                  ],
                  results: [
                    {
                      status: 'skipped',
                      retry: 0,
                      duration: 0,
                      attachments: [],
                      annotations: [
                        createPlaywrightCheckAnnotation({
                          checkId: '4',
                          measured: true,
                          assertion: 'should not pass when skipped',
                          outcome: 'passed',
                        }),
                      ],
                    },
                  ],
                },
              ],
            },
            {
              id: 'test-flaky',
              title: 'fails attempt 0 then passes attempt 1',
              file: 'e2e/checks.spec.ts',
              line: 50,
              column: 1,
              tests: [
                {
                  projectName: 'chromium',
                  expectedStatus: 'passed',
                  status: 'flaky',
                  results: [
                    {
                      status: 'failed',
                      retry: 0,
                      duration: 5,
                      error: { message: 'transient fail' },
                      attachments: [],
                      annotations: [
                        createPlaywrightCheckAnnotation({
                          checkId: '5',
                          measured: 'attempt-0-bad',
                          assertion: 'check 5',
                          outcome: 'passed',
                        }),
                      ],
                    },
                    {
                      status: 'passed',
                      retry: 1,
                      duration: 5,
                      attachments: [],
                      annotations: [
                        createPlaywrightCheckAnnotation({
                          checkId: '5',
                          measured: 'attempt-1-ok',
                          assertion: 'check 5',
                          outcome: 'passed',
                        }),
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
      errors: [],
    })

    const summary = summarizePlaywrightReport(jsonReport, { path: '/tmp/checks.json' })
    expect(summary.status).toBe('complete')
    expect(summary.checkObservations).toEqual([
      {
        checkId: '1',
        testId: 'test-pass',
        measured: 576,
        assertion: 'proseWidthPx >= 240',
        outcome: 'passed',
      },
      {
        checkId: '2',
        testId: 'test-pass',
        measured: '0px',
        assertion: 'overflow <= 1px',
        outcome: 'passed',
      },
      {
        checkId: '3',
        testId: 'test-fail',
        measured: 90,
        assertion: 'proseWidthPx >= 240',
        outcome: 'failed',
      },
      {
        checkId: '4',
        testId: 'test-skip',
        measured: true,
        assertion: 'should not pass when skipped',
        outcome: 'skipped',
      },
      {
        checkId: '5',
        testId: 'test-flaky',
        measured: 'attempt-1-ok',
        assertion: 'check 5',
        outcome: 'passed',
      },
    ])

    // Verify nativeCheckObservations enforces identical honesty on feedback reporter JSONL.
    const eventsJsonl =
      [
        JSON.stringify({
          id: 'test-pass',
          passed: true,
          resultStatus: 'passed',
          expectedStatus: 'passed',
          checkAnnotations: [
            createPlaywrightCheckAnnotation({
              checkId: '1',
              measured: 576,
              assertion: 'proseWidthPx >= 240',
              outcome: 'passed',
            }),
          ],
        }),
        JSON.stringify({
          id: 'test-fail',
          resultStatus: 'failed',
          expectedStatus: 'passed',
          error: 'boom',
          checkAnnotations: [
            createPlaywrightCheckAnnotation({
              checkId: '3',
              measured: 90,
              assertion: 'proseWidthPx >= 240',
              outcome: 'passed',
            }),
          ],
        }),
        JSON.stringify({
          id: 'test-expected-fail',
          passed: true,
          resultStatus: 'failed',
          expectedStatus: 'failed',
          checkAnnotations: [
            createPlaywrightCheckAnnotation({
              checkId: '3b',
              measured: 'xfail',
              assertion: 'test.fail() must never be reported passed',
              outcome: 'passed',
            }),
          ],
        }),
        JSON.stringify({
          id: 'test-skip',
          skipped: true,
          resultStatus: 'skipped',
          expectedStatus: 'skipped',
          checkAnnotations: [
            createPlaywrightCheckAnnotation({
              checkId: '4',
              measured: true,
              assertion: 'skipped test',
              outcome: 'passed',
            }),
          ],
        }),
      ].join('\n') + '\n'

    expect(nativeCheckObservations(eventsJsonl)).toEqual([
      {
        checkId: '1',
        testId: 'test-pass',
        measured: 576,
        assertion: 'proseWidthPx >= 240',
        outcome: 'passed',
      },
      {
        checkId: '3',
        testId: 'test-fail',
        measured: 90,
        assertion: 'proseWidthPx >= 240',
        outcome: 'failed',
      },
      {
        checkId: '3b',
        testId: 'test-expected-fail',
        measured: 'xfail',
        assertion: 'test.fail() must never be reported passed',
        outcome: 'failed',
      },
      {
        checkId: '4',
        testId: 'test-skip',
        measured: true,
        assertion: 'skipped test',
        outcome: 'skipped',
      },
    ])
  })

  it.skipIf(playwright === null)(
    'captures genuine Playwright mol-check and check-observation annotations via feedbackReporterSource and JSON report while preserving CHECK N: stdout',
    () => {
      const dir = mkdtempSync('/tmp/mol-pw-obs-')
      try {
        const reporterPath = join(dir, 'feedback-reporter.cjs')
        const eventsPath = join(dir, 'events.jsonl')
        const reportPath = join(dir, 'report.json')
        writeFileSync(reporterPath, feedbackReporterSource(), 'utf8')
        writeFileSync(
          join(dir, 'obs.spec.js'),
          [
            `const { test, expect } = require(${JSON.stringify(playwright!.testPackage)})`,
            `test('passes with annotation and CHECK stdout', async ({}, testInfo) => {`,
            `  console.log('CHECK 1: proseWidthPx=576')`,
            `  testInfo.annotations.push({ type: 'mol-check', description: JSON.stringify({ checkId: '1', measured: 576, assertion: 'proseWidthPx >= 240', outcome: 'passed' }) })`,
            `  testInfo.annotations.push({ type: 'check-observation', description: JSON.stringify({ checkId: '2', measured: '0px', assertion: 'overflow <= 1px' }) })`,
            `  expect(576).toBeGreaterThanOrEqual(240)`,
            `})`,
            `test('fails after pushing passed annotation', async ({}, testInfo) => {`,
            `  testInfo.annotations.push({ type: 'mol-check', description: JSON.stringify({ checkId: '3', measured: 100, assertion: 'proseWidthPx >= 240', outcome: 'passed' }) })`,
            `  expect(100).toBeGreaterThanOrEqual(240)`,
            `})`,
            `test('skipped test with static annotation', { annotation: { type: 'mol-check', description: JSON.stringify({ checkId: '4', measured: true, assertion: 'must stay skipped', outcome: 'passed' }) } }, async () => {`,
            `  test.skip(true, 'skipped intentionally')`,
            `})`,
          ].join('\n'),
          'utf8',
        )

        let stdout = ''
        try {
          stdout = execFileSync(
            playwright!.cli,
            ['test', 'obs.spec.js', `--reporter=${reporterPath},list,json`, '--workers=1'],
            {
              cwd: dir,
              env: {
                ...process.env,
                PLAYWRIGHT_JSON_OUTPUT_FILE: reportPath,
                MOL_TEST_FEEDBACK_EVENTS: eventsPath,
              },
              encoding: 'utf8',
              timeout: 120_000,
              stdio: 'pipe',
            },
          )
        } catch (error) {
          const err = error as { stdout?: string; stderr?: string }
          stdout = `${err.stdout ?? ''}${err.stderr ?? ''}`
        }

        // Legacy CHECK N: stdout remains completely intact.
        expect(stdout).toContain('CHECK 1: proseWidthPx=576')

        const report = summarizePlaywrightReport(readFileSync(reportPath, 'utf8'), {
          path: reportPath,
        })
        const nativeObs = nativeCheckObservations(readFileSync(eventsPath, 'utf8'))

        for (const observations of [report.checkObservations ?? [], nativeObs]) {
          expect(observations).toHaveLength(4)
          expect(
            observations.map(({ checkId, measured, outcome }) => ({ checkId, measured, outcome })),
          ).toEqual([
            { checkId: '1', measured: 576, outcome: 'passed' },
            { checkId: '2', measured: '0px', outcome: 'passed' },
            { checkId: '3', measured: 100, outcome: 'failed' },
            { checkId: '4', measured: true, outcome: 'skipped' },
          ])
          expect(observations.every((obs) => obs.testId.length > 0)).toBe(true)
        }
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
    60_000,
  )
})
