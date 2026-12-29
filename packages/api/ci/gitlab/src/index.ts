/**
 * GitLab CI/CD pipelines (`.gitlab-ci.yml`) for molecule.dev projects: typed
 * pipeline config, a zero-dependency YAML emitter that quotes every value for
 * GitLab's YAML 1.1 parser, a validator, and pre-built pipelines — project CI
 * with `lint` / `test` / `build` / `deploy` stages, Postgres/Redis services,
 * Node.js matrix, JUnit reports, Fly.io / Docker / kaniko / GitLab Pages
 * deploys, and npm releases.
 *
 * GitLab reads ONE root file, `.gitlab-ci.yml`: combine pipelines with
 * `mergePipelines()`, never write a second root file. Write the file with
 * `generatePipeline()`, which validates the config and throws on the mistakes
 * GitLab would only reject after the push (undeclared stage, job without
 * `script`, `needs` naming a missing job, reserved job name); `toYAML()`
 * serializes without checks.
 *
 * @example
 * ```typescript
 * import { writeFileSync } from 'node:fs'
 * import { generatePipeline, pipelinePath, pipelines } from '@molecule/api-ci-gitlab'
 *
 * const ci = pipelines.projectCi({
 *   database: true,
 *   redis: true,
 *   e2e: true,
 *   deploy: [{ target: 'fly', environment: 'staging', app: 'my-app-staging' }],
 * })
 *
 * writeFileSync(pipelinePath(), generatePipeline(ci))
 * ```
 *
 * @example
 * ```typescript
 * // Multi-environment deploys, Pages, Kaniko images, and custom jobs:
 * import { writeFileSync } from 'node:fs'
 *
 * import {
 *   commonRules,
 *   commonScripts,
 *   generatePipeline,
 *   mergePipelines,
 *   NODE_TEMPLATE_JOB,
 *   nodeJobTemplate,
 *   pipelinePath,
 *   pipelines,
 * } from '@molecule/api-ci-gitlab'
 * import type { PipelineConfig } from '@molecule/api-ci-gitlab'
 *
 * // Full-stack API + app: lint, typecheck, unit tests against Postgres and
 * // Redis (DATABASE_URL / REDIS_URL are set, `db:setup` runs first), Playwright
 * // E2E, build, then deploys: staging on every default-branch push,
 * // production on version tags behind a manual gate.
 * const ci = pipelines.projectCi({
 *   database: true,
 *   redis: true,
 *   e2e: true,
 *   test: { junit: 'junit.xml' },
 *   deploy: [
 *     { target: 'fly', environment: 'staging', app: 'my-app-staging' },
 *     {
 *       target: 'fly',
 *       environment: 'production',
 *       app: 'my-app',
 *       url: 'https://my-app.fly.dev',
 *       on: 'tags',
 *       tagRegex: '^v\\d+\\.\\d+\\.\\d+$',
 *       manual: true,
 *     },
 *   ],
 * })
 *
 * // GitLab runs one root file: merge more pipelines into it.
 * writeFileSync(pipelinePath(), generatePipeline(mergePipelines(ci, pipelines.integrationTests())))
 *
 * // Static app published with GitLab Pages (build output `dist/`):
 * const site = generatePipeline(pipelines.projectCi({ deploy: { target: 'pages' } }))
 *
 * // A container image pushed to the project's GitLab registry with kaniko:
 * const image = generatePipeline(
 *   pipelines.projectCi({ deploy: { target: 'kaniko', environment: 'production' } }),
 * )
 *
 * // A custom pipeline from the same building blocks:
 * const custom: PipelineConfig = {
 *   workflow: commonRules.standardWorkflow(),
 *   stages: ['test'],
 *   jobs: {
 *     [NODE_TEMPLATE_JOB]: nodeJobTemplate({ nodeVersion: '24' }),
 *     audit: {
 *       stage: 'test',
 *       extends: NODE_TEMPLATE_JOB,
 *       script: [commonScripts.run('lint'), 'npm audit --omit=dev'],
 *     },
 *   },
 * }
 * console.log(site.length, image.length, generatePipeline(custom))
 * ```
 *
 * @remarks
 * Gotchas the generated pipelines already handle — keep them in mind when
 * building custom configs:
 *
 * - Services are reachable at their alias (`postgres`, `redis`), NOT at
 *   `localhost` as on GitHub-hosted runners. `commonServices` returns the
 *   service plus the matching `DATABASE_URL` / `REDIS_URL`.
 * - Cache paths must be inside the project directory: npm installs with
 *   `npm ci --cache .npm --prefer-offline` and caches `.npm/`; a cache of
 *   `~/.npm` is never saved, and caching `node_modules` with `npm ci` is
 *   wasted (it deletes `node_modules` first). `cache:key:files` takes at
 *   most two files.
 * - Secrets go in Settings > CI/CD > Variables, Masked and Protected. A
 *   Protected variable is EMPTY in pipelines for unprotected branches and
 *   tags, so protect the default branch and the release tag pattern
 *   (Settings > Repository). Generated deploy and release jobs check their
 *   variables first and fail with that explanation instead of a vague auth
 *   error. Masked values must be a single line; store multi-line secrets
 *   (JSON keys, PEM files) as File-type variables. Environment-scoped
 *   variables let staging and production share one name (`FLY_API_TOKEN`).
 * - The manual production gate (`manual: true`) puts `when: manual` with
 *   `allow_failure: false` on the deploy rule, so the pipeline shows as
 *   blocked until someone runs it. For approvals, also mark the environment
 *   as protected (Settings > CI/CD > Protected environments).
 * - `deploy: { target: 'docker' }` uses Docker-in-Docker and needs privileged
 *   runners (GitLab.com hosted runners qualify). Use `'kaniko'` on runners
 *   that cannot be privileged; upstream kaniko is no longer maintained, so
 *   pin `kanikoImage` to a build you trust.
 * - GitLab Pages needs a job named `pages` that uploads `public/`;
 *   `deploy: { target: 'pages' }` creates it and adds `publicDir` to the
 *   build job's artifacts.
 * - Version-like strings stay quoted in the YAML on purpose: unquoted,
 *   `'20.10'` reads back as the float `20.1`, and GitLab's YAML 1.1 parser
 *   reads `on`, `yes` and `2026-12-17` as a boolean and a date.
 * - Tests run from source in the `test` stage before `build`; if your tests
 *   need build output, pass `test: { command: 'npm run build && npm test' }`.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './generator.js'
export * from './pipelines/index.js'
export * from './validate.js'
