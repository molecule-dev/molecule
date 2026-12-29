/** The Release publish gate: CI verdict for one exact commit, and the workflow step that calls it. */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

import { load } from 'js-yaml'
import { afterEach, describe, expect, it } from 'vitest'

import { ciVerdict, macosIntelFallbackJobs, readCiRuns } from '../ci-green-for-commit.mjs'

const ROOT = path.resolve(import.meta.dirname, '../..')
const SHA = '337f85363d4aaecd544a434039574700dd2bca5e'
const OTHER = 'f'.repeat(40)
const run = (id, created, status, conclusion, sha = SHA) => ({
  id,
  head_sha: sha,
  created_at: created,
  status,
  conclusion,
})
// The observed 2026-10-30 race: the push run passed, then the daily scheduled run
// started on the same commit and was still running when Release read the newest run.
const pushGreen = run(41065086468, '2026-10-30T13:25:02Z', 'completed', 'success')
// A re-run keeps its id and created_at; only run_attempt and run_started_at move.
const attempt = (base, n, started, status, conclusion) => ({
  ...base,
  run_attempt: n,
  run_started_at: started,
  status,
  conclusion,
})
const schedulePending = run(41065610090, '2026-10-30T13:43:37Z', 'in_progress', null)

describe('ciVerdict', () => {
  it('accepts a passed push run that a newer in-progress scheduled run would have hidden', () => {
    expect(ciVerdict([schedulePending, pushGreen], SHA)).toMatchObject({
      passed: true,
      runId: 41065086468,
    })
  })

  it('refuses when no run for the commit has finished', () => {
    expect(ciVerdict([schedulePending], SHA)).toEqual({
      passed: false,
      reason: `no finished CI run for ${SHA} yet (1 still running)`,
    })
    expect(ciVerdict([], SHA).passed).toBe(false)
  })

  it('ignores runs for another commit', () => {
    const elsewhere = run(1, '2026-10-30T14:00:00Z', 'completed', 'success', OTHER)
    expect(ciVerdict([elsewhere], SHA).passed).toBe(false)
  })

  it('lets a newer conclusive failure block an earlier pass', () => {
    const failed = run(3, '2026-10-30T14:00:00Z', 'completed', 'failure')
    expect(ciVerdict([pushGreen, failed], SHA)).toMatchObject({ passed: false, runId: 3 })
    const timedOut = run(4, '2026-10-30T14:00:00Z', 'completed', 'timed_out')
    expect(ciVerdict([timedOut, pushGreen], SHA).passed).toBe(false)
  })

  it('accepts a passing re-run after a failure', () => {
    const failed = run(2, '2026-10-30T13:00:00Z', 'completed', 'failure')
    expect(ciVerdict([failed, pushGreen], SHA)).toMatchObject({ passed: true, runId: pushGreen.id })
  })

  it('lets every newer finished non-passing run block an earlier pass, unknown ones included', () => {
    for (const conclusion of [
      'action_required',
      'neutral',
      'startup_failure',
      'some_future_value',
    ]) {
      const blocked = run(6, '2026-10-30T14:00:00Z', 'completed', conclusion)
      expect(ciVerdict([pushGreen, blocked], SHA), conclusion).toEqual({
        passed: false,
        reason: `CI run 6 for ${SHA} ended ${conclusion}`,
        runId: 6,
      })
    }
  })

  it('does not let a cancelled, skipped or stale run decide either way', () => {
    for (const conclusion of ['cancelled', 'skipped', 'stale']) {
      const withdrawn = run(5, '2026-10-30T14:00:00Z', 'completed', conclusion)
      expect(ciVerdict([withdrawn, pushGreen], SHA).passed, conclusion).toBe(true)
      expect(ciVerdict([withdrawn], SHA)).toEqual({
        passed: false,
        reason: `no CI run reached a verdict for ${SHA}`,
      })
    }
  })
})

describe('re-runs', () => {
  const pushFailed = attempt(
    run(7, '2026-10-30T10:00:00Z', 'completed', 'failure'),
    1,
    '2026-10-30T10:00:00Z',
    'completed',
    'failure',
  )
  const scheduledGreen = attempt(
    run(8, '2026-10-30T11:00:00Z', 'completed', 'success'),
    1,
    '2026-10-30T11:00:00Z',
    'completed',
    'success',
  )

  it('orders attempts by when they started, not by the run created_at a re-run keeps', () => {
    const rerunFailed = attempt(pushFailed, 2, '2026-10-30T12:00:00Z', 'completed', 'failure')
    expect(ciVerdict([rerunFailed, scheduledGreen], SHA)).toEqual({
      passed: false,
      reason: `CI run 7 attempt 2 for ${SHA} ended failure`,
      runId: 7,
    })
    const rerunGreen = attempt(pushFailed, 2, '2026-10-30T12:00:00Z', 'completed', 'success')
    const scheduledFailed = { ...scheduledGreen, conclusion: 'failure' }
    expect(ciVerdict([rerunGreen, scheduledFailed], SHA)).toMatchObject({ passed: true, runId: 7 })
  })

  /** A fake `gh api` serving the run list, individual earlier attempts, and attempt jobs. */
  const ghServing = (runs, attempts, jobsByAttempt = {}) => {
    const calls = []
    const exec = (_cmd, args, _options, done) => {
      calls.push(args[2])
      const jobsMatch = /actions\/runs\/(\d+)\/attempts\/(\d+)\/jobs(?:\?.*)?$/.exec(args[2])
      if (jobsMatch) {
        const list = jobsByAttempt[`${jobsMatch[1]}:${jobsMatch[2]}`] ?? []
        return done(null, list.map((j) => JSON.stringify(j)).join('\n'))
      }
      const match = /actions\/runs\/(\d+)\/attempts\/(\d+)$/.exec(args[2])
      if (!match) return done(null, runs.map((r) => JSON.stringify(r)).join('\n'))
      const found = attempts.find(
        (a) => a.id === Number(match[1]) && a.run_attempt === Number(match[2]),
      )
      done(null, found ? JSON.stringify(found) : '')
    }
    return { exec, calls }
  }

  it('a cancelled or still-running retry of a failed run does not hide that failure', async () => {
    for (const [status, conclusion] of [
      ['completed', 'cancelled'],
      ['in_progress', null],
    ]) {
      const retry = attempt(pushFailed, 2, '2026-10-30T12:00:00Z', status, conclusion)
      const olderGreen = { ...scheduledGreen, run_started_at: '2026-10-30T09:00:00Z' }
      const { exec, calls } = ghServing([retry, olderGreen], [pushFailed])
      const runs = await readCiRuns('molecule-dev/molecule', SHA, { exec })
      expect(calls).toContain('repos/molecule-dev/molecule/actions/runs/7/attempts/1')
      expect(ciVerdict(runs, SHA), String(conclusion)).toEqual({
        passed: false,
        reason: `CI run 7 for ${SHA} ended failure`,
        runId: 7,
      })
    }
  })

  it('reads back past withdrawn attempts to the newest conclusive one, and passes when it passed', async () => {
    const first = attempt(pushFailed, 1, '2026-10-30T10:00:00Z', 'completed', 'success')
    const second = attempt(pushFailed, 2, '2026-10-30T10:30:00Z', 'completed', 'cancelled')
    const third = attempt(pushFailed, 3, '2026-10-30T11:30:00Z', 'completed', 'cancelled')
    const { exec, calls } = ghServing([third], [first, second])
    const runs = await readCiRuns('molecule-dev/molecule', SHA, { exec })
    expect(calls.filter((c) => c.includes('/attempts/'))).toEqual([
      'repos/molecule-dev/molecule/actions/runs/7/attempts/2',
      'repos/molecule-dev/molecule/actions/runs/7/attempts/1',
    ])
    expect(ciVerdict(runs, SHA)).toMatchObject({ passed: true, runId: 7 })
  })

  it('fetches attempt jobs for a decisive failure and passes when covered by a passing Mac Intel fallback', async () => {
    const { exec, calls } = ghServing([pushFailed], [], {
      '7:1': [
        { name: 'lint', status: 'completed', conclusion: 'success', steps: [] },
        { name: 'swift-parity-macos', status: 'completed', conclusion: 'cancelled', steps: [] },
        {
          name: 'swift-parity-macos-intel',
          status: 'completed',
          conclusion: 'success',
          steps: [{ name: 'Build SwiftUI and test Apple providers', conclusion: 'success' }],
        },
        { name: 'ruby-parity', status: 'completed', conclusion: 'skipped', steps: [] },
      ],
    })
    const runs = await readCiRuns('molecule-dev/molecule', SHA, { exec })
    expect(calls).toContain(
      'repos/molecule-dev/molecule/actions/runs/7/attempts/1/jobs?per_page=100',
    )
    expect(ciVerdict(runs, SHA)).toEqual({
      passed: true,
      reason: `CI run 7 passed for ${SHA} (macOS Intel fallback: swift-parity-macos-intel)`,
      runId: 7,
    })
  })

  it('fails closed on real Apple Silicon workflow failures, failed Intel fallbacks, or other red jobs', () => {
    expect(
      macosIntelFallbackJobs([
        {
          name: 'swift-parity-macos',
          status: 'completed',
          conclusion: 'failure',
          steps: [{ name: 'Set up job', conclusion: 'failure' }],
        },
        {
          name: 'swift-parity-macos-intel',
          status: 'completed',
          conclusion: 'success',
          steps: [{ name: 'Build SwiftUI and test Apple providers', conclusion: 'success' }],
        },
      ]),
    ).toEqual(['swift-parity-macos-intel'])

    // Real workflow step failure on Apple Silicon must stay red even if Intel passes.
    expect(
      ciVerdict(
        [
          {
            ...pushFailed,
            jobs: [
              { name: 'lint', status: 'completed', conclusion: 'success', steps: [] },
              {
                name: 'swift-parity-macos',
                status: 'completed',
                conclusion: 'failure',
                steps: [
                  { name: 'Set up job', conclusion: 'success' },
                  { name: 'Build SwiftUI and test Apple providers', conclusion: 'failure' },
                ],
              },
              {
                name: 'swift-parity-macos-intel',
                status: 'completed',
                conclusion: 'success',
                steps: [{ name: 'Build SwiftUI and test Apple providers', conclusion: 'success' }],
              },
            ],
          },
        ],
        SHA,
      ).passed,
    ).toBe(false)

    // Intel skipped/failed or another job failed must stay red.
    for (const badJobs of [
      [],
      [
        { name: 'swift-parity-macos', status: 'completed', conclusion: 'cancelled', steps: [] },
        { name: 'swift-parity-macos-intel', status: 'completed', conclusion: 'skipped', steps: [] },
      ],
      [
        { name: 'swift-parity-macos', status: 'completed', conclusion: 'cancelled', steps: [] },
        { name: 'swift-parity-macos-intel', status: 'completed', conclusion: 'failure', steps: [] },
      ],
      [
        { name: 'tests (3)', status: 'completed', conclusion: 'failure', steps: [] },
        { name: 'swift-parity-macos', status: 'completed', conclusion: 'cancelled', steps: [] },
        { name: 'swift-parity-macos-intel', status: 'completed', conclusion: 'success', steps: [] },
      ],
    ]) {
      expect(ciVerdict([{ ...pushFailed, jobs: badJobs }], SHA).passed).toBe(false)
    }
  })

  it('does not read earlier attempts of a run whose latest attempt is conclusive', async () => {
    const rerunGreen = attempt(pushFailed, 2, '2026-10-30T12:00:00Z', 'completed', 'success')
    const { exec, calls } = ghServing([rerunGreen], [pushFailed])
    await readCiRuns('molecule-dev/molecule', SHA, { exec })
    expect(calls).toHaveLength(1)
  })

  it('refuses rather than guesses when an earlier attempt cannot be read', async () => {
    const retry = attempt(pushFailed, 2, '2026-10-30T12:00:00Z', 'completed', 'cancelled')
    const { exec } = ghServing([retry], [])
    await expect(readCiRuns('molecule-dev/molecule', SHA, { exec })).rejects.toThrow(
      /run 7 attempt 1 is missing/,
    )
  })
})

describe('readCiRuns', () => {
  it('reads every page for the exact commit and parses one run per line', async () => {
    let call
    const exec = (cmd, args, options, done) => {
      call = { cmd, args, options }
      done(null, `${JSON.stringify(pushGreen)}\n${JSON.stringify(schedulePending)}\n`)
    }
    await expect(readCiRuns('molecule-dev/molecule', SHA, { exec })).resolves.toEqual([
      pushGreen,
      schedulePending,
    ])
    expect(call.cmd).toBe('gh')
    expect(call.args).toContain('--paginate')
    expect(call.args).toContain(
      `repos/molecule-dev/molecule/actions/workflows/ci.yml/runs?head_sha=${SHA}&per_page=100`,
    )
    expect(call.options.timeout).toBe(60_000)
  })

  it('rejects a transport failure or a timeout instead of reading it as a verdict', async () => {
    const exec = (_cmd, _args, _options, done) => done(new Error('Command timed out'), '')
    await expect(readCiRuns('molecule-dev/molecule', SHA, { exec })).rejects.toThrow(
      /reading CI runs failed: Command timed out/,
    )
  })
})

describe('Release workflow guard step', () => {
  const dirs = []
  afterEach(() => dirs.splice(0).forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })))

  const guardOf = (yaml) =>
    load(yaml).jobs.release.steps.find(
      (step) => step.name === 'Guard — CI is green for this commit',
    )

  /** Run a guard step's shell with a fake `gh` serving `runs` (newest first). */
  function runGuard(guard, runs, { ghExit = 0, attempts = [], jobsByAttempt = {} } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-guard-'))
    dirs.push(dir)
    fs.mkdirSync(path.join(dir, 'bin'))
    fs.writeFileSync(path.join(dir, 'runs.json'), JSON.stringify(runs))
    fs.writeFileSync(path.join(dir, 'attempts.json'), JSON.stringify(attempts))
    fs.writeFileSync(path.join(dir, 'jobs.json'), JSON.stringify(jobsByAttempt))
    // --paginate --jq '.workflow_runs[]' prints one run per line; the original
    // guard's per_page=1 query printed the newest run's conclusion, or "none".
    fs.writeFileSync(
      path.join(dir, 'bin', 'gh'),
      `#!/usr/bin/env node
const runs = JSON.parse(require('fs').readFileSync(${JSON.stringify(path.join(dir, 'runs.json'))}, 'utf8'))
if (${ghExit}) process.exit(${ghExit})
const attempts = JSON.parse(require('fs').readFileSync(${JSON.stringify(path.join(dir, 'attempts.json'))}, 'utf8'))
const jobsByAttempt = JSON.parse(require('fs').readFileSync(${JSON.stringify(path.join(dir, 'jobs.json'))}, 'utf8'))
const endpoint = (process.argv[4] ?? '').split('?')[0]
const parts = endpoint.split('/')
if (parts.at(-1) === 'jobs' && parts.at(-3) === 'attempts') {
  const list = jobsByAttempt[parts.at(-4) + ':' + parts.at(-2)] ?? []
  for (const job of list) console.log(JSON.stringify(job))
} else if (parts.at(-2) === 'attempts') {
  const one = [Number(parts.at(-3)), Number(parts.at(-1))]
  console.log(JSON.stringify(attempts.find((a) => a.id === one[0] && a.run_attempt === one[1]) ?? null))
} else if (process.argv.includes('--paginate')) {
  for (const r of runs) console.log(JSON.stringify(r))
} else {
  console.log(runs[0]?.conclusion ?? 'none')
}
`,
      { mode: 0o755 },
    )
    return spawnSync('bash', ['-c', guard.run], {
      cwd: ROOT,
      env: {
        ...process.env,
        PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`,
        GITHUB_REPOSITORY: 'molecule-dev/molecule',
        GITHUB_SHA: SHA,
      },
      encoding: 'utf8',
    })
  }

  const current = guardOf(fs.readFileSync(path.join(ROOT, '.github/workflows/release.yml'), 'utf8'))

  it('the original newest-run guard refused the observed green commit', () => {
    // The guard's shell as it stood at 337f85363, which read only the newest run.
    const original = {
      run: `set -eu
conclusion="$(gh api \\
  "repos/\${GITHUB_REPOSITORY}/actions/workflows/ci.yml/runs?head_sha=\${GITHUB_SHA}&per_page=1" \\
  --jq '.workflow_runs[0].conclusion // "none"')"
if [ "$conclusion" != "success" ]; then
  echo "::error::CI has not passed for \${GITHUB_SHA} (status: \${conclusion})." >&2
  exit 1
fi`,
    }
    expect(runGuard(original, [schedulePending, pushGreen]).status).toBe(1)
    expect(runGuard(original, [pushGreen]).status).toBe(0)
  })

  it('publishes past an in-progress scheduled run when the push run passed', () => {
    const result = runGuard(current, [schedulePending, pushGreen])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain(`CI passed for ${SHA}`)
  })

  it('publishes when Apple Silicon failed runner acquisition and the paired Mac Intel fallback passed', () => {
    const failed = run(10, '2026-10-30T14:00:00Z', 'completed', 'failure')
    const result = runGuard(current, [failed], {
      jobsByAttempt: {
        '10:1': [
          { name: 'lint', status: 'completed', conclusion: 'success', steps: [] },
          { name: 'swift-parity-macos', status: 'completed', conclusion: 'cancelled', steps: [] },
          {
            name: 'swift-parity-macos-intel',
            status: 'completed',
            conclusion: 'success',
            steps: [{ name: 'Build SwiftUI and test Apple providers', conclusion: 'success' }],
          },
        ],
      },
    })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('macOS Intel fallback: swift-parity-macos-intel')
  })

  it('refuses when a cancelled retry would hide the failed attempt before it', () => {
    const failed = attempt(
      run(9, '2026-10-30T14:00:00Z', 'completed', 'failure'),
      1,
      '2026-10-30T14:00:00Z',
      'completed',
      'failure',
    )
    const cancelledRetry = attempt(failed, 2, '2026-10-30T14:30:00Z', 'completed', 'cancelled')
    const result = runGuard(current, [cancelledRetry, pushGreen], { attempts: [failed] })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(`CI run 9 for ${SHA} ended failure`)
  })

  it('refuses a failed, missing or unreadable CI result', () => {
    const failed = run(9, '2026-10-30T14:00:00Z', 'completed', 'failure')
    expect(runGuard(current, [failed, pushGreen]).status).toBe(1)
    expect(runGuard(current, [schedulePending]).status).toBe(1)
    expect(runGuard(current, []).status).toBe(1)
    const unreadable = runGuard(current, [pushGreen], { ghExit: 4 })
    expect(unreadable.status).toBe(1)
    expect(unreadable.stderr).toContain('reading CI runs failed')
  })
})
