/**
 * Reusable building blocks for GitLab CI pipelines: script lines, caches,
 * service containers, rules, and the hidden `.node` job template.
 *
 * @module
 */

import {
  assertBranchName,
  assertImageTag,
  assertVariableName,
  fail,
  resolvePackageManager,
  toRegexLiteral,
} from './guards.js'
import type {
  DeployTriggerOptions,
  NodeJobOptions,
  PackageManager,
  PipelineCache,
  PipelineJob,
  PipelineRule,
  PipelineWorkflow,
  PostgresServiceOptions,
  RedisServiceOptions,
  ServiceConnection,
} from './types.js'

/** Node.js image tag Node jobs use by default (`node:24`, an LTS line). */
export const DEFAULT_NODE_VERSION = '24'

/** pnpm version installed when `packageManager` is `'pnpm'`. */
export const DEFAULT_PNPM_VERSION = '10'

/** Name of the hidden job template every generated Node.js job `extends`. */
export const NODE_TEMPLATE_JOB = '.node'

/** Canonical stage order of generated pipelines. */
export const STANDARD_STAGES: readonly string[] = ['lint', 'test', 'build', 'deploy']

/**
 * Reusable script lines. Each method returns one shell command (or a list
 * for multi-command steps) to place in a job's `script` / `before_script`.
 */
export const commonScripts = {
  /**
   * Dependency install lines. npm uses `npm ci --cache .npm --prefer-offline`
   * so the download cache lives INSIDE the project directory, where GitLab can
   * cache it (pair with `commonCache.node()`). pnpm is installed with npm (no
   * corepack, which Node.js 25+ no longer bundles) and keeps its store in
   * `.pnpm-store`.
   *
   * @param packageManager - `'npm'` (default) or `'pnpm'`.
   * @param options - Optional settings.
   * @param options.pnpmVersion - pnpm version to install (default: `'10'`).
   * @returns The install command lines.
   */
  install: (
    packageManager: PackageManager = 'npm',
    options?: { pnpmVersion?: string },
  ): string[] => {
    if (resolvePackageManager(packageManager) === 'npm')
      return ['npm ci --cache .npm --prefer-offline']
    const version = assertImageTag(options?.pnpmVersion ?? DEFAULT_PNPM_VERSION, 'pnpmVersion')
    return [
      `npm install --global pnpm@${version}`,
      'pnpm config set store-dir .pnpm-store',
      'pnpm install --frozen-lockfile',
    ]
  },

  /**
   * Runs a `package.json` script.
   *
   * @param script - Script name, e.g. `'lint'`.
   * @param packageManager - `'npm'` (default) or `'pnpm'`.
   * @returns The command line.
   */
  run: (script: string, packageManager: PackageManager = 'npm'): string =>
    `${resolvePackageManager(packageManager)} run ${script}`,

  /**
   * Runs the `build` script.
   *
   * @param packageManager - `'npm'` (default) or `'pnpm'`.
   * @returns The command line.
   */
  build: (packageManager: PackageManager = 'npm'): string =>
    commonScripts.run('build', packageManager),

  /**
   * Runs the `test` script.
   *
   * @param packageManager - `'npm'` (default) or `'pnpm'`.
   * @returns The command line.
   */
  test: (packageManager: PackageManager = 'npm'): string =>
    `${resolvePackageManager(packageManager)} test`,

  /**
   * Runs the `lint` script.
   *
   * @param packageManager - `'npm'` (default) or `'pnpm'`.
   * @returns The command line.
   */
  lint: (packageManager: PackageManager = 'npm'): string =>
    commonScripts.run('lint', packageManager),

  /**
   * Runs the `typecheck` script.
   *
   * @param packageManager - `'npm'` (default) or `'pnpm'`.
   * @returns The command line.
   */
  typecheck: (packageManager: PackageManager = 'npm'): string =>
    commonScripts.run('typecheck', packageManager),

  /**
   * Runs the scaffold's `db:setup` migrations script.
   *
   * @param packageManager - `'npm'` (default) or `'pnpm'`.
   * @returns The command line.
   */
  migrate: (packageManager: PackageManager = 'npm'): string =>
    commonScripts.run('db:setup', packageManager),

  /**
   * Installs Chromium and its system libraries for Playwright (the `node`
   * images are Debian and run as root, so `--with-deps` works as-is).
   *
   * @param packageManager - `'npm'` (default) or `'pnpm'`.
   * @returns The command line.
   */
  installPlaywright: (packageManager: PackageManager = 'npm'): string =>
    resolvePackageManager(packageManager) === 'pnpm'
      ? 'pnpm exec playwright install --with-deps chromium'
      : 'npx playwright install --with-deps chromium',

  /**
   * Guard lines that fail the job with an actionable message when a required
   * CI/CD variable is empty. The usual cause is not a missing variable but a
   * PROTECTED variable read from an unprotected branch or tag, where GitLab
   * silently supplies an empty value — the message says so.
   *
   * @param names - Variable names to require.
   * @returns One guard command per variable.
   */
  requireVariables: (names: string[]): string[] =>
    names.map((name) => {
      assertVariableName(name, 'required variable')
      return (
        `if [ -z "\${${name}:-}" ]; then echo "${name} is empty. Add it under Settings > CI/CD > Variables ` +
        `(Masked, Protected) and run this job on a protected branch or tag: protected variables are empty ` +
        `on unprotected refs."; exit 1; fi`
      )
    }),
}

/**
 * Cache definitions.
 */
export const commonCache = {
  /**
   * Package-manager download cache keyed on the lockfile hash. Caches the
   * download cache, never `node_modules` (`npm ci` deletes `node_modules`
   * before installing, so caching it is pure overhead).
   *
   * @param packageManager - `'npm'` (default) or `'pnpm'`.
   * @returns The cache entry.
   */
  node: (packageManager: PackageManager = 'npm'): PipelineCache =>
    resolvePackageManager(packageManager) === 'pnpm'
      ? { key: { files: ['pnpm-lock.yaml'] }, paths: ['.pnpm-store/'] }
      : { key: { files: ['package-lock.json'] }, paths: ['.npm/'] },
}

/**
 * Escapes `$` for a GitLab variable value (`$$` is a literal dollar sign).
 *
 * @param value - Raw value.
 * @returns The escaped value.
 */
const escapeVariableValue = (value: string): string => value.split('$').join('$$')

/**
 * Service containers with the connection variables a job needs to reach them.
 * GitLab services are reachable at their alias (`postgres`, `redis`), NOT at
 * `localhost` as on GitHub-hosted runners.
 */
export const commonServices = {
  /**
   * Postgres service (`alias: postgres`) and its `DATABASE_URL`. The runner
   * waits for the service's TCP port, and the official image opens it only
   * after initialization, so no wait loop is needed.
   *
   * @param options - Image and throwaway test credentials.
   * @returns The service and `{ DATABASE_URL }`.
   */
  postgres: (options: PostgresServiceOptions = {}): ServiceConnection => {
    const image = options.image ?? 'postgres:16'
    const user = options.user ?? 'molecule'
    const password = options.password ?? 'molecule'
    const database = options.database ?? 'app_test'
    for (const [label, value] of Object.entries({ image, user, password, database })) {
      if (typeof value !== 'string' || value === '' || /[\r\n]/.test(value)) {
        fail(`database.${label} must be a non-empty single-line string`)
      }
    }
    const url =
      `postgres://${encodeURIComponent(user)}:${encodeURIComponent(password)}` +
      `@postgres:5432/${encodeURIComponent(database)}`
    return {
      service: {
        name: image,
        alias: 'postgres',
        variables: {
          POSTGRES_USER: escapeVariableValue(user),
          POSTGRES_PASSWORD: escapeVariableValue(password),
          POSTGRES_DB: escapeVariableValue(database),
        },
      },
      variables: { DATABASE_URL: escapeVariableValue(url) },
    }
  },

  /**
   * Redis service (`alias: redis`) and its `REDIS_URL`.
   *
   * @param options - Image override.
   * @returns The service and `{ REDIS_URL }`.
   */
  redis: (options: RedisServiceOptions = {}): ServiceConnection => {
    const image = options.image ?? 'redis:7'
    if (typeof image !== 'string' || image === '' || /[\r\n]/.test(image)) {
      fail('redis.image must be a non-empty single-line string')
    }
    return {
      service: { name: image, alias: 'redis' },
      variables: { REDIS_URL: 'redis://redis:6379' },
    }
  },
}

/**
 * Rule builders.
 */
export const commonRules = {
  /**
   * Workflow rules that run merge-request pipelines, branch pipelines when no
   * MR is open (no duplicate branch + MR pipelines), and tag pipelines.
   *
   * @returns The `workflow:` block.
   */
  standardWorkflow: (): PipelineWorkflow => ({
    rules: [
      { if: '$CI_PIPELINE_SOURCE == "merge_request_event"' },
      { if: '$CI_COMMIT_BRANCH && $CI_OPEN_MERGE_REQUESTS', when: 'never' },
      { if: '$CI_COMMIT_BRANCH' },
      { if: '$CI_COMMIT_TAG' },
    ],
  }),

  /**
   * Matches merge-request pipelines.
   *
   * @returns The rule.
   */
  mergeRequests: (): PipelineRule => ({ if: '$CI_PIPELINE_SOURCE == "merge_request_event"' }),

  /**
   * Matches pushes to the project's default branch (`$CI_DEFAULT_BRANCH`,
   * whatever it is named — usually `main`).
   *
   * @returns The rule.
   */
  defaultBranch: (): PipelineRule => ({ if: '$CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH' }),

  /**
   * Matches pushes to one named branch.
   *
   * @param name - Branch name.
   * @returns The rule.
   */
  branch: (name: string): PipelineRule => ({
    if: `$CI_COMMIT_BRANCH == "${assertBranchName(name, 'branch')}"`,
  }),

  /**
   * Matches tag pipelines, optionally only tags matching an RE2 regex.
   *
   * @param regex - Regex source without slashes, e.g. `'^v\\d+'`.
   * @returns The rule.
   */
  tags: (regex?: string): PipelineRule => ({
    if:
      regex === undefined
        ? '$CI_COMMIT_TAG'
        : `$CI_COMMIT_TAG =~ ${toRegexLiteral(regex, 'tagRegex')}`,
  }),

  /**
   * Rules for a deploy job: default branch (or `branch`), tags (optionally
   * filtered by `tagRegex`), or both — each with the manual gate when
   * `manual` is set. Contradictory options throw instead of silently never
   * deploying.
   *
   * @param options - Trigger options.
   * @returns The `rules:` list.
   */
  deploy: (options: DeployTriggerOptions = {}): PipelineRule[] => {
    const on = options.on ?? 'default-branch'
    if (on !== 'default-branch' && on !== 'tags' && on !== 'default-branch-and-tags') {
      fail(
        `deploy "on" must be "default-branch", "tags" or "default-branch-and-tags", got ${JSON.stringify(on)}`,
      )
    }
    if (options.branch !== undefined && on === 'tags') {
      fail('deploy "branch" is set but "on" is "tags", so the branch would never deploy')
    }
    if (options.tagRegex !== undefined && on === 'default-branch') {
      fail(
        'deploy "tagRegex" is set but "on" is "default-branch"; use on: "tags" or "default-branch-and-tags"',
      )
    }
    const gate: PipelineRule = options.manual ? { when: 'manual', allow_failure: false } : {}
    const rules: PipelineRule[] = []
    if (on !== 'tags') {
      const branchRule =
        options.branch === undefined
          ? commonRules.defaultBranch()
          : commonRules.branch(options.branch)
      rules.push({ ...branchRule, ...gate })
    }
    if (on !== 'default-branch') rules.push({ ...commonRules.tags(options.tagRegex), ...gate })
    return rules
  },
}

/**
 * Hidden `.node` job template: Node.js image, lockfile-keyed download cache,
 * dependency install in `before_script`, and `interruptible: true` (a newer
 * pipeline on the same ref cancels it). Jobs use it with `extends: '.node'`.
 *
 * @param options - Package manager, Node.js version or image.
 * @returns The template job.
 */
export const nodeJobTemplate = (options: NodeJobOptions = {}): PipelineJob => {
  const packageManager = resolvePackageManager(options.packageManager)
  const image =
    options.image ??
    `node:${assertImageTag(options.nodeVersion ?? DEFAULT_NODE_VERSION, 'nodeVersion')}`
  if (typeof image !== 'string' || image === '' || /\s/.test(image)) {
    fail(
      `image must be a non-empty image reference without whitespace, got ${JSON.stringify(image)}`,
    )
  }
  return {
    image,
    cache: commonCache.node(packageManager),
    before_script: commonScripts.install(packageManager, { pnpmVersion: options.pnpmVersion }),
    interruptible: true,
  }
}
