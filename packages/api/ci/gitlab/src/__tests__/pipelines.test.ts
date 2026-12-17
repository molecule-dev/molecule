/**
 * Tests for the pre-built pipelines across project shapes: full-stack API +
 * app, static app, Postgres + Redis services, Node.js matrix, JUnit and
 * coverage reports, deploy targets, npm releases and integration tests.
 */

import { describe, expect, it } from 'vitest'

import type { PipelineConfig, ProjectCiOptions } from '../index.js'
import {
  DEFAULT_MATRIX_NODE_VERSIONS,
  generatePipeline,
  NODE_TEMPLATE_JOB,
  pipelines,
  validatePipeline,
} from '../index.js'

/**
 * Asserts a config is valid and renders, returning the YAML.
 *
 * @param config - Pipeline config.
 * @returns The generated file.
 */
const render = (config: PipelineConfig): string => {
  expect(validatePipeline(config)).toEqual([])
  return generatePipeline(config)
}

describe('pipelines.ci', () => {
  it('runs tests then build on MRs, branches and tags', () => {
    const config = pipelines.ci()
    expect(config.stages).toEqual(['test', 'build'])
    expect(config.workflow?.rules).toHaveLength(4)
    expect(Object.keys(config.jobs)).toEqual([NODE_TEMPLATE_JOB, 'test', 'build'])
    expect(config.jobs.test).toEqual({ stage: 'test', extends: '.node', script: ['npm test'] })
    expect(config.jobs.build).toEqual({
      stage: 'build',
      extends: '.node',
      script: ['npm run build'],
    })
    const yaml = render(config)
    expect(yaml).toContain(".node:\n  image: 'node:24'")
    expect(yaml).toContain('test:\n  stage: test\n  extends: .node\n  script:\n    - npm test')
  })

  it('supports pnpm', () => {
    const config = pipelines.ci({ packageManager: 'pnpm' })
    expect(config.jobs.test.script).toEqual(['pnpm test'])
    expect(config.jobs[NODE_TEMPLATE_JOB].before_script).toContain('pnpm install --frozen-lockfile')
  })
})

describe('pipelines.projectCi — defaults', () => {
  it('runs lint, typecheck, test and build in the standard stages', () => {
    const config = pipelines.projectCi()
    expect(config.stages).toEqual(['lint', 'test', 'build'])
    expect(Object.keys(config.jobs)).toEqual([
      NODE_TEMPLATE_JOB,
      'lint',
      'typecheck',
      'test',
      'build',
    ])
    expect(config.jobs.lint).toEqual({ stage: 'lint', extends: '.node', script: ['npm run lint'] })
    expect(config.jobs.typecheck).toEqual({
      stage: 'lint',
      extends: '.node',
      script: ['npm run typecheck'],
    })
    expect(config.jobs.test.script).toEqual(['npm test'])
    expect(config.jobs.test.services).toBeUndefined()
    expect(config.jobs.test.variables).toBeUndefined()
    expect(config.jobs.test.artifacts).toBeUndefined()
    expect(config.jobs.build.artifacts).toBeUndefined()
    expect(config.default).toBeUndefined()
    render(config)
  })

  it('disables jobs individually and drops unused stages', () => {
    const config = pipelines.projectCi({ lint: false, typecheck: false, build: false })
    expect(config.stages).toEqual(['test'])
    expect(Object.keys(config.jobs)).toEqual([NODE_TEMPLATE_JOB, 'test'])
    render(config)
  })

  it('refuses a pipeline with every job disabled', () => {
    expect(() =>
      pipelines.projectCi({ lint: false, typecheck: false, test: false, build: false }),
    ).toThrow('every job disabled')
  })

  it('writes runner tags to default:tags', () => {
    const config = pipelines.projectCi({ runnerTags: ['docker', 'linux'] })
    expect(config.default).toEqual({ tags: ['docker', 'linux'] })
    expect(render(config)).toContain('default:\n  tags:\n    - docker\n    - linux')
    expect(() => pipelines.projectCi({ runnerTags: [''] })).toThrow('runnerTags')
  })
})

describe('pipelines.projectCi — full-stack API + app', () => {
  const options: ProjectCiOptions = {
    database: true,
    redis: true,
    e2e: true,
    test: {
      junit: 'junit.xml',
      coverageReport: { format: 'cobertura', path: 'coverage/cobertura-coverage.xml' },
      coverage: '/All files[^|]*\\|[^|]*\\s+([\\d\\.]+)/',
    },
    deploy: [
      { target: 'fly', environment: 'staging', app: 'acme-staging' },
      {
        target: 'fly',
        environment: 'production',
        app: 'acme',
        on: 'tags',
        tagRegex: '^v\\d+\\.\\d+\\.\\d+$',
        manual: true,
      },
    ],
  }

  it('wires Postgres + Redis services into test and e2e with migrations first', () => {
    const config = pipelines.projectCi(options)
    expect(config.stages).toEqual(['lint', 'test', 'build', 'deploy'])
    for (const name of ['test', 'e2e']) {
      const job = config.jobs[name]
      expect(job.services).toEqual([
        {
          name: 'postgres:16',
          alias: 'postgres',
          variables: {
            POSTGRES_USER: 'molecule',
            POSTGRES_PASSWORD: 'molecule',
            POSTGRES_DB: 'app_test',
          },
        },
        { name: 'redis:7', alias: 'redis' },
      ])
      expect(job.variables).toEqual({
        DATABASE_URL: 'postgres://molecule:molecule@postgres:5432/app_test',
        REDIS_URL: 'redis://redis:6379',
      })
      expect(job.script?.[0]).toBe('npm run db:setup')
    }
    expect(config.jobs.test.script).toEqual(['npm run db:setup', 'npm test'])
    expect(config.jobs.e2e.script).toEqual([
      'npm run db:setup',
      'npx playwright install --with-deps chromium',
      'npm run test:e2e',
    ])
    expect(config.jobs.e2e.artifacts).toEqual({
      when: 'always',
      expire_in: '1 week',
      paths: ['playwright-report/', 'test-results/'],
    })
  })

  it('uploads JUnit and coverage reports even when tests fail', () => {
    const config = pipelines.projectCi(options)
    expect(config.jobs.test.artifacts).toEqual({
      when: 'always',
      expire_in: '1 week',
      reports: {
        junit: 'junit.xml',
        coverage_report: { coverage_format: 'cobertura', path: 'coverage/cobertura-coverage.xml' },
      },
    })
    expect(config.jobs.test.coverage).toBe('/All files[^|]*\\|[^|]*\\s+([\\d\\.]+)/')
  })

  it('deploys staging on the default branch and production on tags behind a manual gate', () => {
    const config = pipelines.projectCi(options)
    expect(config.jobs['deploy-staging'].rules).toEqual([
      { if: '$CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH' },
    ])
    expect(config.jobs['deploy-production'].rules).toEqual([
      { if: '$CI_COMMIT_TAG =~ /^v\\d+\\.\\d+\\.\\d+$/', when: 'manual', allow_failure: false },
    ])
    // Fly builds remotely: deploy jobs need no build artifacts and wait for every earlier stage.
    expect(config.jobs['deploy-production'].needs).toBeUndefined()
    expect(config.jobs.build.artifacts).toBeUndefined()
    const yaml = render(config)
    expect(yaml).toContain(
      "    - if: '$CI_COMMIT_TAG =~ /^v\\d+\\.\\d+\\.\\d+$/'\n      when: manual\n      allow_failure: false",
    )
  })

  it('accepts custom service settings', () => {
    const config = pipelines.projectCi({
      database: { image: 'postgres:17', database: 'acme' },
      redis: { image: 'redis:8' },
    })
    expect(config.jobs.test.services?.[0]).toMatchObject({ name: 'postgres:17' })
    expect(config.jobs.test.services?.[1]).toMatchObject({ name: 'redis:8' })
    expect(config.jobs.test.variables?.DATABASE_URL).toBe(
      'postgres://molecule:molecule@postgres:5432/acme',
    )
  })

  it('runs Redis without a database (no migrations)', () => {
    const config = pipelines.projectCi({ redis: true })
    expect(config.jobs.test.script).toEqual(['npm test'])
    expect(config.jobs.test.variables).toEqual({ REDIS_URL: 'redis://redis:6379' })
  })

  it('accepts JUnit as a list and a custom test command', () => {
    const config = pipelines.projectCi({
      test: { command: 'npm run build && npm test', junit: ['api/junit.xml', 'app/junit.xml'] },
    })
    expect(config.jobs.test.script).toEqual(['npm run build && npm test'])
    expect(config.jobs.test.artifacts?.reports?.junit).toEqual(['api/junit.xml', 'app/junit.xml'])
  })

  it('rejects bad report settings', () => {
    expect(() => pipelines.projectCi({ test: { coverage: 'All files' } })).toThrow('test.coverage')
    expect(() => pipelines.projectCi({ test: { junit: '/abs/junit.xml' } })).toThrow('test.junit')
    expect(() =>
      pipelines.projectCi({
        test: { coverageReport: { format: 'lcov' as 'cobertura', path: 'x' } },
      }),
    ).toThrow('coverageReport.format')
  })
})

describe('pipelines.projectCi — Node.js matrix', () => {
  it('runs the test job once per version with node:$NODE_VERSION', () => {
    const config = pipelines.projectCi({ nodeVersions: ['22', '24'] })
    expect(config.jobs.test.image).toBe('node:$NODE_VERSION')
    expect(config.jobs.test.parallel).toEqual({ matrix: [{ NODE_VERSION: ['22', '24'] }] })
    expect(render(config)).toContain("      - NODE_VERSION:\n          - '22'\n          - '24'")
  })

  it('rejects empty, repeated or invalid versions and impossible combinations', () => {
    expect(() => pipelines.projectCi({ nodeVersions: [] })).toThrow('at least one version')
    expect(() => pipelines.projectCi({ nodeVersions: ['24', '24'] })).toThrow('must not repeat')
    expect(() => pipelines.projectCi({ nodeVersions: ['24 x'] })).toThrow('nodeVersions entry')
    expect(() => pipelines.projectCi({ nodeVersions: ['24'], image: 'node:24' })).toThrow(
      'cannot be combined',
    )
    expect(() => pipelines.projectCi({ nodeVersions: ['24'], test: false })).toThrow(
      'test is false',
    )
  })
})

describe('pipelines.projectCi — static app on GitLab Pages', () => {
  it('builds dist/ as an artifact and publishes it from the pages job', () => {
    const config = pipelines.projectCi({ deploy: { target: 'pages' } })
    expect(config.stages).toEqual(['lint', 'test', 'build', 'deploy'])
    expect(config.jobs.build.artifacts).toEqual({ paths: ['dist'], expire_in: '1 week' })
    expect(config.jobs.pages.needs).toEqual([{ job: 'build', artifacts: true }])
    expect(config.jobs.pages.script).toEqual(['rm -rf public', 'cp -r dist public'])
    render(config)
  })

  it('merges extra build artifacts with the pages output and honors expireIn', () => {
    const config = pipelines.projectCi({
      build: {
        command: 'npm run build:app',
        artifacts: ['app/dist/', 'reports'],
        expireIn: '2 days',
      },
      deploy: { target: 'pages', publicDir: 'app/dist' },
    })
    expect(config.jobs.build.script).toEqual(['npm run build:app'])
    expect(config.jobs.build.artifacts).toEqual({
      paths: ['app/dist', 'reports'],
      expire_in: '2 days',
    })
  })

  it('refuses a pages deploy without the build job', () => {
    expect(() => pipelines.projectCi({ build: false, deploy: { target: 'pages' } })).toThrow(
      'build is false',
    )
  })
})

describe('pipelines.projectCi — deploy targets', () => {
  it('generates docker and kaniko image deploys for different environments', () => {
    const config = pipelines.projectCi({
      deploy: [
        { target: 'docker', environment: 'staging' },
        { target: 'kaniko', environment: 'production', on: 'tags', manual: true },
      ],
    })
    expect(config.jobs['deploy-staging'].image).toBe('docker:28-cli')
    expect(config.jobs['deploy-production'].image).toEqual({
      name: 'gcr.io/kaniko-project/executor:debug',
      entrypoint: [''],
    })
    render(config)
  })

  it('refuses two deploys for the same environment and two pages deploys', () => {
    expect(() =>
      pipelines.projectCi({
        deploy: [
          { target: 'fly', environment: 'production' },
          { target: 'docker', environment: 'production' },
        ],
      }),
    ).toThrow('two deploy targets produce the job "deploy-production"')
    expect(() =>
      pipelines.projectCi({ deploy: [{ target: 'pages' }, { target: 'pages', publicDir: 'out' }] }),
    ).toThrow('two deploy targets produce the job "pages"')
  })
})

describe('pipelines.ciMatrix', () => {
  it('tests the maintained Node.js lines by default', () => {
    const config = pipelines.ciMatrix()
    expect(DEFAULT_MATRIX_NODE_VERSIONS).toEqual(['22', '24', '26'])
    expect(config.jobs.test.parallel).toEqual({ matrix: [{ NODE_VERSION: ['22', '24', '26'] }] })
    expect(config.jobs.test.image).toBe('node:$NODE_VERSION')
    expect(config.jobs.test.script).toEqual(['npm run build', 'npm test'])
    render(config)
  })

  it('accepts custom versions and pnpm', () => {
    const config = pipelines.ciMatrix(['20.10', '22'], { packageManager: 'pnpm' })
    expect(config.jobs.test.parallel).toEqual({ matrix: [{ NODE_VERSION: ['20.10', '22'] }] })
    expect(config.jobs.test.script).toEqual(['pnpm run build', 'pnpm test'])
    expect(render(config)).toContain("- '20.10'")
  })
})

describe('pipelines.release', () => {
  it('publishes on v* tags with an .npmrc auth line that references (never embeds) the token', () => {
    const config = pipelines.release()
    const job = config.jobs['npm-publish']
    expect(config.stages).toEqual(['deploy'])
    expect(job.rules).toEqual([{ if: '$CI_COMMIT_TAG =~ /^v/' }])
    expect(job.interruptible).toBe(false)
    expect(job.resource_group).toBe('npm-publish')
    expect(job.script?.[0]).toContain('${NPM_TOKEN:-}')
    expect(job.script?.slice(1)).toEqual([
      "printf '\\n//registry.npmjs.org/:_authToken=${NPM_TOKEN}\\n' >> .npmrc",
      'npm run build',
      'npm test',
      'npm publish --access public',
    ])
    expect(job.id_tokens).toBeUndefined()
    render(config)
  })

  it('supports a custom token variable, tag regex, restricted access and pnpm', () => {
    const job = pipelines.release({
      tokenVariable: 'NPM_PUBLISH_TOKEN',
      tagRegex: '^release-',
      access: 'restricted',
      packageManager: 'pnpm',
    }).jobs['npm-publish']
    expect(job.rules).toEqual([{ if: '$CI_COMMIT_TAG =~ /^release-/' }])
    expect(job.script?.[1]).toBe(
      "printf '\\n//registry.npmjs.org/:_authToken=${NPM_PUBLISH_TOKEN}\\n' >> .npmrc",
    )
    expect(job.script?.at(-1)).toBe('pnpm publish --access restricted --no-git-checks')
  })

  it('uses npm OIDC trusted publishing without a stored token', () => {
    const job = pipelines.release({ auth: 'trusted-publishing' }).jobs['npm-publish']
    expect(job.id_tokens).toEqual({
      NPM_ID_TOKEN: { aud: 'npm:registry.npmjs.org' },
      SIGSTORE_ID_TOKEN: { aud: 'sigstore' },
    })
    expect(job.script).toEqual([
      'npm install --global npm@11',
      'npm run build',
      'npm test',
      'npm publish --access public',
    ])
    expect(job.script?.join('\n')).not.toContain('NPM_TOKEN')
  })

  it('packs with pnpm and publishes the tarball with npm for trusted publishing', () => {
    const job = pipelines.release({ auth: 'trusted-publishing', packageManager: 'pnpm' }).jobs[
      'npm-publish'
    ]
    expect(job.script?.slice(-2)).toEqual([
      'pnpm pack --pack-destination .release',
      'npm publish .release/*.tgz --access public',
    ])
  })

  it('rejects invalid release options', () => {
    expect(() => pipelines.release({ auth: 'password' as 'token' })).toThrow('release auth')
    expect(() => pipelines.release({ access: 'private' as 'public' })).toThrow('release access')
    expect(() => pipelines.release({ auth: 'trusted-publishing', tokenVariable: 'X' })).toThrow(
      'only applies',
    )
    expect(() => pipelines.release({ tokenVariable: 'NPM-TOKEN' })).toThrow('tokenVariable')
  })
})

describe('pipelines.integrationTests', () => {
  it('runs build + test:integration against Postgres and Redis with test credentials', () => {
    const config = pipelines.integrationTests()
    const job = config.jobs['integration-test']
    expect(job.services).toEqual([
      {
        name: 'postgres:16',
        alias: 'postgres',
        variables: { POSTGRES_USER: 'test', POSTGRES_PASSWORD: 'test', POSTGRES_DB: 'test' },
      },
      { name: 'redis:7', alias: 'redis' },
    ])
    expect(job.variables).toEqual({
      DATABASE_URL: 'postgres://test:test@postgres:5432/test',
      REDIS_URL: 'redis://redis:6379',
    })
    expect(job.script).toEqual(['npm run build', 'npm run test:integration'])
    render(config)
  })

  it('accepts service overrides', () => {
    const job = pipelines.integrationTests({
      database: { image: 'postgres:17' },
      redis: { image: 'valkey/valkey:8' },
    }).jobs['integration-test']
    expect(job.services?.[0]).toMatchObject({ name: 'postgres:17' })
    expect(job.services?.[1]).toMatchObject({ name: 'valkey/valkey:8' })
  })
})
