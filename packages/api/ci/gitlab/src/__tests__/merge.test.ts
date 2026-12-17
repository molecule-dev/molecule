/**
 * Tests for `mergePipelines()` — combining pipelines into one root file.
 */

import { describe, expect, it } from 'vitest'

import type { PipelineConfig } from '../index.js'
import {
  generatePipeline,
  mergePipelines,
  NODE_TEMPLATE_JOB,
  pipelines,
  validatePipeline,
} from '../index.js'

/**
 * Builds a one-job config with the given stages.
 *
 * @param stages - Stage list.
 * @param job - Job name (its stage is the first stage).
 * @returns The config.
 */
const withStages = (
  stages: string[] | undefined,
  job = `job-${(stages ?? ['test']).join('-')}`,
): PipelineConfig => ({
  stages,
  jobs: { [job]: { stage: stages?.[0], script: ['x'] } },
})

describe('mergePipelines', () => {
  it('combines projectCi with release and integrationTests into one valid file', () => {
    const merged = mergePipelines(
      pipelines.projectCi(),
      pipelines.release(),
      pipelines.integrationTests(),
    )
    expect(merged.stages).toEqual(['lint', 'test', 'build', 'deploy'])
    expect(Object.keys(merged.jobs)).toEqual([
      NODE_TEMPLATE_JOB,
      'lint',
      'typecheck',
      'test',
      'build',
      'npm-publish',
      'integration-test',
    ])
    expect(merged.workflow).toEqual(pipelines.ci().workflow)
    expect(validatePipeline(merged)).toEqual([])
    expect(generatePipeline(merged)).toContain('npm-publish:')
  })

  it('returns a copy for a single input', () => {
    const ci = pipelines.ci()
    const merged = mergePipelines(ci)
    expect(merged).toEqual({ ...ci, include: undefined, variables: undefined, default: undefined })
    expect(merged.jobs).not.toBe(ci.jobs)
  })

  it('requires at least one pipeline', () => {
    expect(() => mergePipelines()).toThrow('at least one pipeline')
  })

  it('refuses two different jobs with the same name', () => {
    expect(() => mergePipelines(pipelines.ci(), pipelines.ciMatrix())).toThrow(
      'job "test" is defined differently in two pipelines',
    )
  })

  it('refuses .node templates built with different options', () => {
    expect(() =>
      mergePipelines(pipelines.ci(), pipelines.integrationTests({ nodeVersion: '22' })),
    ).toThrow('job ".node" is defined differently')
  })

  it('unions variables and refuses conflicting values', () => {
    const a: PipelineConfig = { variables: { A: '1', SHARED: 'x' }, jobs: { a: { script: ['x'] } } }
    const b: PipelineConfig = { variables: { B: '2', SHARED: 'x' }, jobs: { b: { script: ['y'] } } }
    expect(mergePipelines(a, b).variables).toEqual({ A: '1', SHARED: 'x', B: '2' })
    const c: PipelineConfig = { variables: { SHARED: 'other' }, jobs: { c: { script: ['z'] } } }
    expect(() => mergePipelines(a, c)).toThrow('variable "SHARED" has different values')
  })

  it('requires workflow and default to agree', () => {
    const a: PipelineConfig = {
      workflow: { rules: [{ if: '$CI_COMMIT_TAG' }] },
      jobs: { a: { script: ['x'] } },
    }
    const b: PipelineConfig = {
      workflow: { rules: [{ if: '$CI_COMMIT_BRANCH' }] },
      jobs: { b: { script: ['y'] } },
    }
    expect(() => mergePipelines(a, b)).toThrow('"workflow" differs')
    expect(mergePipelines(a, { jobs: { c: { script: ['z'] } } }).workflow).toEqual(a.workflow)
    expect(() =>
      mergePipelines(
        { default: { tags: ['a'] }, jobs: { a: { script: ['x'] } } },
        { default: { tags: ['b'] }, jobs: { b: { script: ['y'] } } },
      ),
    ).toThrow('"default" differs')
  })

  it('concatenates include entries without duplicates', () => {
    const a: PipelineConfig = { include: [{ local: 'a.yml' }], jobs: { a: { script: ['x'] } } }
    const b: PipelineConfig = {
      include: [{ local: 'a.yml' }, { template: 'Security/SAST.gitlab-ci.yml' }],
      jobs: { b: { script: ['y'] } },
    }
    expect(mergePipelines(a, b).include).toEqual([
      { local: 'a.yml' },
      { template: 'Security/SAST.gitlab-ci.yml' },
    ])
  })

  it('treats undefined fields as absent when comparing duplicate jobs', () => {
    const a: PipelineConfig = { jobs: { same: { script: ['x'], stage: undefined } } }
    const b: PipelineConfig = { jobs: { same: { script: ['x'] } } }
    expect(Object.keys(mergePipelines(a, b).jobs)).toEqual(['same'])
  })

  describe('stage ordering', () => {
    it.each<[string[] | undefined, string[] | undefined, string[] | undefined]>([
      [
        ['test', 'build'],
        ['test', 'deploy'],
        ['test', 'build', 'deploy'],
      ],
      [
        ['test', 'build', 'deploy'],
        ['lint', 'test'],
        ['lint', 'test', 'build', 'deploy'],
      ],
      [['test'], ['deploy'], ['test', 'deploy']],
      [['deploy'], ['lint', 'test'], ['lint', 'test', 'deploy']],
      [
        ['lint', 'test', 'build', 'deploy'],
        ['build', 'scan', 'deploy'],
        ['lint', 'test', 'build', 'scan', 'deploy'],
      ],
      [
        ['lint', 'test', 'build', 'deploy'],
        ['security'],
        ['lint', 'test', 'build', 'deploy', 'security'],
      ],
      [
        ['lint', 'test'],
        ['security', 'test'],
        ['lint', 'security', 'test'],
      ],
      [undefined, ['test'], ['test']],
      [['test'], undefined, ['test']],
      [undefined, undefined, undefined],
    ])('merges %j with %j into %j', (a, b, expected) => {
      expect(mergePipelines(withStages(a, 'a'), withStages(b, 'b')).stages).toEqual(expected)
    })

    it('refuses stage lists that order shared stages differently', () => {
      expect(() =>
        mergePipelines(withStages(['build', 'test'], 'a'), withStages(['test', 'build'], 'b')),
      ).toThrow('cannot merge stages: "build" comes before "test"')
    })
  })
})
