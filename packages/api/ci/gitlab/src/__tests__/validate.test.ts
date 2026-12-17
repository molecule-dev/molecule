/**
 * Tests for `validatePipeline()` — each check must fire on a known-bad
 * config and stay silent on the valid variant.
 */

import { describe, expect, it } from 'vitest'

import type { PipelineConfig, PipelineJob } from '../index.js'
import { RESERVED_JOB_NAMES, validatePipeline } from '../index.js'

/**
 * A minimal valid config with optional extra jobs and top-level overrides.
 *
 * @param jobs - Extra jobs.
 * @param overrides - Top-level overrides.
 * @returns The config.
 */
const config = (
  jobs: Record<string, PipelineJob> = {},
  overrides: Partial<PipelineConfig> = {},
): PipelineConfig => ({
  stages: ['test', 'deploy'],
  jobs: { test: { stage: 'test', script: ['npm test'] }, ...jobs },
  ...overrides,
})

describe('validatePipeline', () => {
  it('accepts a valid config', () => {
    expect(validatePipeline(config())).toEqual([])
  })

  it('rejects a non-object jobs field', () => {
    expect(validatePipeline({} as PipelineConfig)).toEqual([
      'config.jobs must be an object of job definitions',
    ])
  })

  it('requires at least one runnable job', () => {
    expect(validatePipeline({ jobs: { '.tpl': { script: ['x'] } } })).toContain(
      'jobs: a pipeline needs at least one job whose name does not start with "."',
    )
  })

  it.each(RESERVED_JOB_NAMES)('rejects the reserved job name %j', (name) => {
    expect(
      validatePipeline(config({ [name]: { stage: 'test', script: ['x'] } })).join('\n'),
    ).toContain('is a reserved GitLab keyword')
  })

  it('rejects empty, overlong and multi-line job names', () => {
    for (const name of [' ', 'x'.repeat(256), 'a\nb']) {
      expect(
        validatePipeline(config({ [name]: { stage: 'test', script: ['x'] } })).join('\n'),
      ).toContain('job names must be 1-255 characters on one line')
    }
  })

  it('rejects duplicate and empty stage names', () => {
    expect(validatePipeline(config({}, { stages: ['test', 'test', ''] }))).toEqual(
      expect.arrayContaining([
        'stages: "test" is declared more than once',
        'stages: stage names must be non-empty strings',
      ]),
    )
  })

  it('rejects a stage that is not declared, including the implicit default stage', () => {
    expect(validatePipeline(config({ qa: { stage: 'qa', script: ['x'] } }))).toContain(
      'jobs["qa"].stage: "qa" is not declared in stages [test, deploy]',
    )
    expect(validatePipeline({ stages: ['build'], jobs: { a: { script: ['x'] } } })).toContain(
      'jobs["a"].stage: "test" is not declared in stages [build]',
    )
  })

  it('uses GitLab default stages when stages is omitted and always allows .pre/.post', () => {
    expect(
      validatePipeline({
        jobs: {
          a: { script: ['x'] },
          b: { stage: 'deploy', script: ['x'] },
          c: { stage: '.pre', script: ['x'] },
        },
      }),
    ).toEqual([])
    expect(validatePipeline({ jobs: { a: { stage: 'lint', script: ['x'] } } })).toContain(
      'jobs["a"].stage: "lint" is not declared in stages [build, test, deploy]',
    )
  })

  it('requires a script directly or through extends', () => {
    expect(validatePipeline(config({ empty: { stage: 'test' } }))).toContain(
      'jobs["empty"]: a job needs a non-empty "script" (directly or through "extends")',
    )
    expect(validatePipeline(config({ blank: { stage: 'test', script: [] } }))).toContain(
      'jobs["blank"]: a job needs a non-empty "script" (directly or through "extends")',
    )
    expect(
      validatePipeline(
        config({ '.tpl': { script: ['x'], stage: 'deploy' }, child: { extends: '.tpl' } }),
      ),
    ).toEqual([])
  })

  it('resolves the stage through extends (last parent wins, own stage wins over parents)', () => {
    const jobs = {
      '.a': { stage: 'test' },
      '.b': { stage: 'qa' },
      child: { extends: ['.a', '.b'], script: ['x'] },
      own: { extends: ['.b'], stage: 'deploy', script: ['x'] },
    }
    const issues = validatePipeline(config(jobs))
    expect(issues).toContain('jobs["child"].stage: "qa" is not declared in stages [test, deploy]')
    expect(issues.join('\n')).not.toContain('jobs["own"]')
  })

  it('rejects extends targets that do not exist and extends cycles', () => {
    expect(
      validatePipeline(config({ child: { extends: '.missing', script: ['x'], stage: 'test' } })),
    ).toContain('jobs["child"].extends: job ".missing" does not exist')
    const issues = validatePipeline(config({ '.a': { extends: '.b' }, '.b': { extends: '.a' } }))
    expect(issues.join('\n')).toContain('extends forms a cycle')
  })

  it('rejects needs and dependencies naming missing or hidden jobs, but allows optional needs', () => {
    const issues = validatePipeline(
      config({
        deploy: {
          stage: 'deploy',
          script: ['x'],
          needs: [
            'build',
            { job: '.tpl' },
            { job: 'maybe', optional: true },
            { job: 'test', artifacts: true },
          ],
          dependencies: ['ghost'],
        },
        '.tpl': { script: ['x'] },
      }),
    )
    expect(issues).toEqual([
      'jobs["deploy"].needs: job "build" does not exist',
      'jobs["deploy"].needs: ".tpl" is a hidden template, not a job',
      'jobs["deploy"].dependencies: job "ghost" does not exist',
    ])
  })

  it('rejects an environment on_stop naming a missing job', () => {
    expect(
      validatePipeline(
        config({
          review: {
            stage: 'deploy',
            script: ['x'],
            environment: { name: 'review', on_stop: 'stop-review' },
          },
        }),
      ),
    ).toContain('jobs["review"].environment.on_stop: job "stop-review" does not exist')
  })

  it('skips reference checks when the config includes other files', () => {
    const jobs = { child: { extends: '.from-include', needs: ['included-job'] } }
    expect(
      validatePipeline(config(jobs, { include: [{ local: '.gitlab/ci/shared.gitlab-ci.yml' }] })),
    ).toEqual([])
  })

  it('checks cache keys, cache count and cache paths', () => {
    const issues = validatePipeline(
      config({
        cached: {
          stage: 'test',
          script: ['x'],
          cache: [
            { key: { files: ['a', 'b', 'c'] }, paths: ['~/.npm', '/root/.cache'] },
            { key: { files: [] } },
            { key: 'x' },
            { key: 'y' },
            { key: 'z' },
          ],
        },
      }),
    )
    expect(issues).toEqual([
      'jobs["cached"].cache: a job can define at most 4 caches (got 5)',
      'jobs["cached"].cache[0].key.files must list 1 or 2 files (GitLab hashes at most two)',
      'jobs["cached"].cache[0].paths: "~/.npm" is outside the project directory and is never cached',
      'jobs["cached"].cache[0].paths: "/root/.cache" is outside the project directory and is never cached',
      'jobs["cached"].cache[1].key.files must list 1 or 2 files (GitLab hashes at most two)',
    ])
  })

  it('checks parallel counts and matrices', () => {
    const job = (parallel: PipelineJob['parallel']): Record<string, PipelineJob> => ({
      p: { stage: 'test', script: ['x'], parallel },
    })
    expect(validatePipeline(config(job(5)))).toEqual([])
    expect(validatePipeline(config(job(0)))).toContain(
      'jobs["p"].parallel must be an integer from 1 to 200 (got 0)',
    )
    expect(validatePipeline(config(job(201)))).toContain(
      'jobs["p"].parallel must be an integer from 1 to 200 (got 201)',
    )
    expect(validatePipeline(config(job(1.5)))).toContain(
      'jobs["p"].parallel must be an integer from 1 to 200 (got 1.5)',
    )
    expect(validatePipeline(config(job({ matrix: [] })))).toContain(
      'jobs["p"].parallel.matrix must list at least one combination',
    )
    expect(validatePipeline(config(job({ matrix: [{ 'BAD-NAME': ['a'], EMPTY: [] }] })))).toEqual([
      'jobs["p"].parallel.matrix[0]: variable name "BAD-NAME" is invalid',
      'jobs["p"].parallel.matrix[0].EMPTY must not be empty',
    ])
    const big = Array.from({ length: 15 }, (_, index) => String(index))
    expect(validatePipeline(config(job({ matrix: [{ A: big, B: big }] })))).toContain(
      'jobs["p"].parallel.matrix expands to 225 jobs (GitLab allows at most 200)',
    )
    expect(validatePipeline(config(job({ matrix: [{ A: 'single', B: ['x', 'y'] }] })))).toEqual([])
  })

  it('checks variable names at every level', () => {
    const issues = validatePipeline(
      config(
        {
          v: {
            stage: 'test',
            script: ['x'],
            variables: { 'MY-VAR': '1' },
            services: ['redis:7', { name: 'postgres:16', variables: { 'PG PASS': 'x' } }],
          },
        },
        { variables: { 'GLOBAL.VAR': 'x', OK_VAR: { value: 'x', description: 'd' } } },
      ),
    )
    expect(issues).toEqual([
      'variables: variable name "GLOBAL.VAR" may contain only letters, digits and "_"',
      'jobs["v"]: variable name "MY-VAR" may contain only letters, digits and "_"',
      'jobs["v"].services["postgres:16"]: variable name "PG PASS" may contain only letters, digits and "_"',
    ])
  })

  it('requires coverage regexes to be wrapped in slashes', () => {
    expect(
      validatePipeline(config({ c: { stage: 'test', script: ['x'], coverage: 'Lines: (\\d+)%' } })),
    ).toContain(
      'jobs["c"].coverage must be a regex wrapped in slashes, e.g. "/Lines\\s*:\\s*(\\d+.?\\d*)%/"',
    )
    expect(
      validatePipeline(
        config({ c: { stage: 'test', script: ['x'], coverage: '/Lines: (\\d+)%/' } }),
      ),
    ).toEqual([])
  })

  it('reports a non-object job', () => {
    expect(validatePipeline(config({ broken: null as unknown as PipelineJob }))).toContain(
      'jobs["broken"]: a job must be an object',
    )
  })
})
