/**
 * Pre-built GitLab CI pipeline factories. Each returns a complete
 * `PipelineConfig` ready for `generatePipeline()`; combine several with
 * `mergePipelines()` (GitLab runs one root `.gitlab-ci.yml`).
 *
 * @module
 */

import {
  commonRules,
  commonScripts,
  commonServices,
  NODE_TEMPLATE_JOB,
  nodeJobTemplate,
  STANDARD_STAGES,
} from './building-blocks.js'
import { deployJob } from './deploy.js'
import {
  assertImageTag,
  assertRelativePath,
  assertVariableName,
  fail,
  resolvePackageManager,
} from './guards.js'
import type {
  DeployOptions,
  IntegrationTestsOptions,
  NodeJobOptions,
  PagesDeployOptions,
  PipelineArtifacts,
  PipelineConfig,
  PipelineJob,
  PipelineParallel,
  ProjectCiOptions,
  ReleaseOptions,
  ServiceConnection,
  TestJobOptions,
} from './types.js'

/**
 * Node.js versions `pipelines.ciMatrix()` tests by default: the maintained
 * lines (Node 20 reached end-of-life in April 2026, so it is not included).
 */
export const DEFAULT_MATRIX_NODE_VERSIONS: readonly string[] = ['22', '24', '26']

/**
 * Builds a `parallel:matrix` over `NODE_VERSION`.
 *
 * @param versions - Node.js image tags.
 * @returns The parallel block.
 */
const nodeMatrix = (versions: readonly string[]): PipelineParallel => {
  if (!Array.isArray(versions) || versions.length === 0)
    fail('nodeVersions must list at least one version')
  versions.forEach((version) => assertImageTag(version, 'nodeVersions entry'))
  if (new Set(versions).size !== versions.length) fail('nodeVersions must not repeat a version')
  return { matrix: [{ NODE_VERSION: [...versions] }] }
}

/**
 * Builds the test job's report artifacts (kept even when tests fail, so the
 * merge request shows which tests broke).
 *
 * @param test - Test options.
 * @returns The artifacts block, or `undefined` when no report is configured.
 */
const testArtifacts = (test: TestJobOptions): PipelineArtifacts | undefined => {
  const junit =
    test.junit === undefined ? [] : Array.isArray(test.junit) ? test.junit : [test.junit]
  junit.forEach((path) => assertRelativePath(path, 'test.junit'))
  const coverageReport = test.coverageReport
  if (coverageReport !== undefined) {
    if (coverageReport.format !== 'cobertura' && coverageReport.format !== 'jacoco') {
      fail(
        `test.coverageReport.format must be "cobertura" or "jacoco", got ${JSON.stringify(coverageReport.format)}`,
      )
    }
    assertRelativePath(coverageReport.path, 'test.coverageReport.path')
  }
  if (junit.length === 0 && coverageReport === undefined) return undefined
  return {
    when: 'always',
    expire_in: '1 week',
    reports: {
      junit: junit.length === 0 ? undefined : test.junit,
      coverage_report:
        coverageReport === undefined
          ? undefined
          : { coverage_format: coverageReport.format, path: coverageReport.path },
    },
  }
}

/**
 * Normalizes the `deploy` option to a list.
 *
 * @param deploy - One target, several, or none.
 * @returns The list.
 */
const deployList = (deploy: ProjectCiOptions['deploy']): DeployOptions[] =>
  deploy === undefined ? [] : Array.isArray(deploy) ? deploy : [deploy]

/**
 * Pre-built pipeline factories. Every factory uses the same workflow rules
 * (merge-request pipelines, branch pipelines without an open MR, tag
 * pipelines) and the same hidden `.node` template, so their outputs merge.
 */
export const pipelines = {
  /**
   * Basic CI: `test` then `build`, on merge requests, branches and tags.
   *
   * @param options - Package manager and Node.js version.
   * @returns The pipeline config.
   */
  ci: (options: NodeJobOptions = {}): PipelineConfig => {
    const packageManager = resolvePackageManager(options.packageManager)
    return {
      workflow: commonRules.standardWorkflow(),
      stages: ['test', 'build'],
      jobs: {
        [NODE_TEMPLATE_JOB]: nodeJobTemplate(options),
        test: {
          stage: 'test',
          extends: NODE_TEMPLATE_JOB,
          script: [commonScripts.test(packageManager)],
        },
        build: {
          stage: 'build',
          extends: NODE_TEMPLATE_JOB,
          script: [commonScripts.build(packageManager)],
        },
      },
    }
  },

  /**
   * Project CI for scaffolded molecule apps — one options object covers every
   * project shape. Stages `lint` (lint + typecheck jobs), `test` (unit tests,
   * with Postgres/Redis services and `db:setup` migrations when configured;
   * optional Playwright E2E), `build` (artifacts for Pages), and `deploy`
   * (environment-scoped jobs gated to the default branch and/or tags,
   * optionally manual). Each job runs a script the scaffold already ships, so
   * a green local `npm run …` means a green pipeline. Deploy jobs wait for
   * every earlier stage, so a failing test never deploys.
   *
   * @param options - Feature toggles (see {@link ProjectCiOptions}).
   * @returns The pipeline config.
   */
  projectCi: (options: ProjectCiOptions = {}): PipelineConfig => {
    const packageManager = resolvePackageManager(options.packageManager)
    const jobs: Record<string, PipelineJob> = { [NODE_TEMPLATE_JOB]: nodeJobTemplate(options) }
    const connections: ServiceConnection[] = []
    if (options.database) {
      connections.push(commonServices.postgres(options.database === true ? {} : options.database))
    }
    if (options.redis)
      connections.push(commonServices.redis(options.redis === true ? {} : options.redis))
    const services =
      connections.length > 0 ? connections.map((connection) => connection.service) : undefined
    const variables =
      connections.length > 0
        ? connections.reduce<Record<string, string>>(
            (merged, connection) => ({ ...merged, ...connection.variables }),
            {},
          )
        : undefined
    const migrate = options.database ? [commonScripts.migrate(packageManager)] : []

    if (options.lint !== false) {
      jobs.lint = {
        stage: 'lint',
        extends: NODE_TEMPLATE_JOB,
        script: [commonScripts.lint(packageManager)],
      }
    }
    if (options.typecheck !== false) {
      jobs.typecheck = {
        stage: 'lint',
        extends: NODE_TEMPLATE_JOB,
        script: [commonScripts.typecheck(packageManager)],
      }
    }

    if (options.test !== false) {
      const test: TestJobOptions = typeof options.test === 'object' ? options.test : {}
      if (options.nodeVersions !== undefined && options.image !== undefined) {
        fail('nodeVersions and image cannot be combined: the matrix runs node:<version> images')
      }
      if (
        test.coverage !== undefined &&
        (typeof test.coverage !== 'string' || !/^\/.+\/$/.test(test.coverage))
      ) {
        fail(
          `test.coverage must be a regex wrapped in slashes, got ${JSON.stringify(test.coverage)}`,
        )
      }
      jobs.test = {
        stage: 'test',
        extends: NODE_TEMPLATE_JOB,
        ...(options.nodeVersions === undefined
          ? {}
          : { image: 'node:$NODE_VERSION', parallel: nodeMatrix(options.nodeVersions) }),
        services,
        variables,
        script: [...migrate, test.command ?? commonScripts.test(packageManager)],
        artifacts: testArtifacts(test),
        coverage: test.coverage,
      }
    } else if (options.nodeVersions !== undefined) {
      fail('nodeVersions runs the test job across versions, but test is false')
    }

    if (options.e2e) {
      jobs.e2e = {
        stage: 'test',
        extends: NODE_TEMPLATE_JOB,
        services,
        variables,
        script: [
          ...migrate,
          commonScripts.installPlaywright(packageManager),
          commonScripts.run('test:e2e', packageManager),
        ],
        artifacts: {
          when: 'always',
          expire_in: '1 week',
          paths: ['playwright-report/', 'test-results/'],
        },
      }
    }

    const deploys = deployList(options.deploy)
    const pagesDirs = deploys
      .filter((deploy): deploy is PagesDeployOptions => deploy.target === 'pages')
      .map((deploy) => assertRelativePath(deploy.publicDir ?? 'dist', 'pages publicDir'))

    if (options.build !== false) {
      const build = typeof options.build === 'object' ? options.build : {}
      const paths = [
        ...new Set([
          ...(build.artifacts ?? []).map((path) => assertRelativePath(path, 'build.artifacts')),
          ...pagesDirs,
        ]),
      ]
      jobs.build = {
        stage: 'build',
        extends: NODE_TEMPLATE_JOB,
        script: [build.command ?? commonScripts.build(packageManager)],
        artifacts: paths.length > 0 ? { paths, expire_in: build.expireIn ?? '1 week' } : undefined,
      }
    } else if (pagesDirs.length > 0) {
      fail("a pages deploy publishes the build job's output, but build is false")
    }

    for (const deploy of deploys) {
      const { name, job } = deployJob(deploy, { buildJob: 'build' })
      if (jobs[name] !== undefined) {
        fail(
          `two deploy targets produce the job "${name}"; give each deploy its own environment ` +
            '(and use at most one pages deploy)',
        )
      }
      jobs[name] = job
    }

    if (Object.keys(jobs).length === 1)
      fail('projectCi() has every job disabled; enable at least one')
    if (options.runnerTags !== undefined) {
      if (
        !Array.isArray(options.runnerTags) ||
        options.runnerTags.some((tag) => typeof tag !== 'string' || tag.trim() === '')
      ) {
        fail('runnerTags must be a list of non-empty strings')
      }
    }
    const used = new Set(Object.values(jobs).map((job) => job.stage))
    return {
      workflow: commonRules.standardWorkflow(),
      stages: STANDARD_STAGES.filter((stage) => used.has(stage)),
      default: options.runnerTags?.length ? { tags: [...options.runnerTags] } : undefined,
      jobs,
    }
  },

  /**
   * CI across several Node.js versions with `parallel:matrix` (one `test`
   * job per version, each running build then tests in `node:<version>`).
   *
   * @param nodeVersions - Versions to test (default: `['22', '24', '26']`).
   * @param options - Package manager settings.
   * @returns The pipeline config.
   */
  ciMatrix: (
    nodeVersions: readonly string[] = DEFAULT_MATRIX_NODE_VERSIONS,
    options: Omit<NodeJobOptions, 'nodeVersion' | 'image'> = {},
  ): PipelineConfig => {
    const packageManager = resolvePackageManager(options.packageManager)
    return {
      workflow: commonRules.standardWorkflow(),
      stages: ['test'],
      jobs: {
        [NODE_TEMPLATE_JOB]: nodeJobTemplate(options),
        test: {
          stage: 'test',
          extends: NODE_TEMPLATE_JOB,
          image: 'node:$NODE_VERSION',
          parallel: nodeMatrix(nodeVersions),
          script: [commonScripts.build(packageManager), commonScripts.test(packageManager)],
        },
      },
    }
  },

  /**
   * npm release on version tags (`^v` by default): builds, tests, then
   * publishes. `auth: 'token'` appends `//registry.npmjs.org/:_authToken=${NPM_TOKEN}`
   * to `.npmrc` (the variable reference, never the token itself) — without an
   * auth line `npm publish` fails with `ENEEDAUTH` even when the variable
   * exists. `NPM_TOKEN` must be Masked + Protected, and the release tags
   * protected (Settings > Repository > Protected tags), or the job sees an
   * empty token and stops with that explanation. `auth: 'trusted-publishing'`
   * uses npm OIDC (`id_tokens` `NPM_ID_TOKEN`); configure this project and
   * `.gitlab-ci.yml` as the package's trusted publisher on npmjs.com first.
   *
   * @param options - Auth mode, tag regex, package manager.
   * @returns The pipeline config.
   */
  release: (options: ReleaseOptions = {}): PipelineConfig => {
    const packageManager = resolvePackageManager(options.packageManager)
    const auth = options.auth ?? 'token'
    if (auth !== 'token' && auth !== 'trusted-publishing') {
      fail(`release auth must be "token" or "trusted-publishing", got ${JSON.stringify(auth)}`)
    }
    const access = options.access ?? 'public'
    if (access !== 'public' && access !== 'restricted') {
      fail(`release access must be "public" or "restricted", got ${JSON.stringify(access)}`)
    }
    const buildAndTest = [commonScripts.build(packageManager), commonScripts.test(packageManager)]
    const job: PipelineJob = {
      stage: 'deploy',
      extends: NODE_TEMPLATE_JOB,
      rules: [commonRules.tags(options.tagRegex ?? '^v')],
      resource_group: 'npm-publish',
      interruptible: false,
      script: [],
    }
    if (auth === 'token') {
      const token = assertVariableName(options.tokenVariable ?? 'NPM_TOKEN', 'tokenVariable')
      job.script = [
        ...commonScripts.requireVariables([token]),
        `printf '\\n//registry.npmjs.org/:_authToken=\${${token}}\\n' >> .npmrc`,
        ...buildAndTest,
        packageManager === 'pnpm'
          ? `pnpm publish --access ${access} --no-git-checks`
          : `npm publish --access ${access}`,
      ]
    } else {
      if (options.tokenVariable !== undefined) fail('tokenVariable only applies to auth: "token"')
      job.id_tokens = {
        NPM_ID_TOKEN: { aud: 'npm:registry.npmjs.org' },
        SIGSTORE_ID_TOKEN: { aud: 'sigstore' },
      }
      job.script = [
        // Trusted publishing needs npm >= 11.5.1.
        'npm install --global npm@11',
        ...buildAndTest,
        ...(packageManager === 'pnpm'
          ? [
              'pnpm pack --pack-destination .release',
              `npm publish .release/*.tgz --access ${access}`,
            ]
          : [`npm publish --access ${access}`]),
      ]
    }
    return {
      workflow: commonRules.standardWorkflow(),
      stages: ['deploy'],
      jobs: { [NODE_TEMPLATE_JOB]: nodeJobTemplate(options), 'npm-publish': job },
    }
  },

  /**
   * Integration tests against Postgres 16 and Redis 7 services, with
   * `DATABASE_URL` (`postgres://test:test@postgres:5432/test`) and
   * `REDIS_URL` (`redis://redis:6379`) set. Runs `build`, then `test:integration`.
   *
   * @param options - Package manager, Node.js version, service overrides.
   * @returns The pipeline config.
   */
  integrationTests: (options: IntegrationTestsOptions = {}): PipelineConfig => {
    const packageManager = resolvePackageManager(options.packageManager)
    const postgres = commonServices.postgres({
      user: 'test',
      password: 'test',
      database: 'test',
      ...options.database,
    })
    const redis = commonServices.redis(options.redis)
    return {
      workflow: commonRules.standardWorkflow(),
      stages: ['test'],
      jobs: {
        [NODE_TEMPLATE_JOB]: nodeJobTemplate(options),
        'integration-test': {
          stage: 'test',
          extends: NODE_TEMPLATE_JOB,
          services: [postgres.service, redis.service],
          variables: { ...postgres.variables, ...redis.variables },
          script: [
            commonScripts.build(packageManager),
            commonScripts.run('test:integration', packageManager),
          ],
        },
      },
    }
  },
}
