/**
 * TypeScript type definitions mirroring the GitLab CI/CD `.gitlab-ci.yml`
 * schema, plus the option shapes of the pre-built pipeline factories.
 *
 * @module
 */

/**
 * Package manager a generated Node.js job installs dependencies with.
 */
export type PackageManager = 'npm' | 'pnpm'

/**
 * A CI/CD variable value. GitLab expands `$NAME` references inside values;
 * write `$$` for a literal dollar sign, or use the object form with
 * `expand: false`. `description`/`options` are only valid on top-level
 * (global) variables, where they prefill the "Run pipeline" form.
 */
export type PipelineVariableValue =
  | string
  | number
  | {
      value: string
      description?: string
      options?: string[]
      expand?: boolean
    }

/**
 * A `variables:` mapping (global, `default`-less job level, or per rule).
 * Keys may contain only letters, digits and underscores.
 */
export type PipelineVariables = Record<string, PipelineVariableValue>

/**
 * The Docker image a job runs in. The object form sets `entrypoint` — images
 * whose entrypoint is a CLI (kaniko, flyctl) need `entrypoint: ['']` so the
 * runner can start its shell.
 */
export type PipelineImage =
  | string
  | {
      name: string
      entrypoint?: string[]
      pull_policy?:
        'always' | 'if-not-present' | 'never' | Array<'always' | 'if-not-present' | 'never'>
    }

/**
 * A service container started beside the job (Postgres, Redis, Docker-in-Docker).
 * The job reaches it at its `alias` hostname (or a name derived from the image),
 * never at `localhost`.
 */
export type PipelineService =
  | string
  | {
      name: string
      alias?: string
      variables?: Record<string, string>
      command?: string[]
      entrypoint?: string[]
    }

/**
 * A cache key computed from the content hash of up to two files (lockfiles).
 */
export interface PipelineCacheKeyFiles {
  files: string[]
  prefix?: string
}

/**
 * A `cache:` entry. Paths must be inside the project directory — a cache of
 * `~/.npm` is silently never saved.
 */
export interface PipelineCache {
  key?: string | PipelineCacheKeyFiles
  paths?: string[]
  policy?: 'pull' | 'push' | 'pull-push'
  when?: 'on_success' | 'on_failure' | 'always'
  untracked?: boolean
  unprotect?: boolean
  fallback_keys?: string[]
}

/**
 * Report files GitLab parses from a job's artifacts (merge-request widgets,
 * test summaries, coverage visualization).
 */
export interface PipelineArtifactsReports {
  junit?: string | string[]
  coverage_report?: {
    coverage_format: 'cobertura' | 'jacoco'
    path: string
  }
  dotenv?: string | string[]
}

/**
 * Files a job keeps after it finishes (downloaded by later jobs and the UI).
 */
export interface PipelineArtifacts {
  paths?: string[]
  exclude?: string[]
  expire_in?: string
  expose_as?: string
  name?: string
  public?: boolean
  untracked?: boolean
  when?: 'on_success' | 'on_failure' | 'always'
  reports?: PipelineArtifactsReports
}

/**
 * When a job (or a matching rule) runs.
 */
export type PipelineWhen = 'on_success' | 'on_failure' | 'always' | 'manual' | 'delayed' | 'never'

/**
 * One `rules:` entry. The first rule whose `if`/`changes`/`exists` all match
 * decides whether — and how — the job (or pipeline) runs.
 */
export interface PipelineRule {
  if?: string
  changes?: string[] | { paths: string[]; compare_to?: string }
  exists?: string[]
  when?: PipelineWhen
  allow_failure?: boolean
  variables?: Record<string, string>
  start_in?: string
}

/**
 * A `needs:` entry: a job name, or an object controlling artifact download.
 */
export type PipelineNeed = string | { job: string; artifacts?: boolean; optional?: boolean }

/**
 * GitLab's deployment tier for an environment (inferred from the name when omitted).
 */
export type DeploymentTier = 'production' | 'staging' | 'testing' | 'development' | 'other'

/**
 * The environment a job deploys to.
 */
export type PipelineEnvironment =
  | string
  | {
      name: string
      url?: string
      on_stop?: string
      action?: 'start' | 'prepare' | 'stop' | 'verify' | 'access'
      auto_stop_in?: string
      deployment_tier?: DeploymentTier
    }

/**
 * Parallel copies of a job: a count (1–200, see `CI_NODE_INDEX`/`CI_NODE_TOTAL`)
 * or a matrix whose variables can appear in `image`, `services` and `tags`.
 */
export type PipelineParallel = number | { matrix: Array<Record<string, string | string[]>> }

/**
 * Automatic retry settings.
 */
export interface PipelineRetry {
  max?: 0 | 1 | 2
  when?: string[]
  exit_codes?: number | number[]
}

/**
 * A job definition. Maps to one top-level key of `.gitlab-ci.yml`. Names that
 * start with `.` are hidden templates (never run, used through `extends`).
 */
export interface PipelineJob {
  stage?: string
  extends?: string | string[]
  image?: PipelineImage
  services?: PipelineService[]
  variables?: PipelineVariables
  before_script?: string[]
  script?: string[]
  after_script?: string[]
  cache?: PipelineCache | PipelineCache[]
  artifacts?: PipelineArtifacts
  rules?: PipelineRule[]
  needs?: PipelineNeed[]
  dependencies?: string[]
  environment?: PipelineEnvironment
  parallel?: PipelineParallel
  when?: PipelineWhen
  allow_failure?: boolean | { exit_codes: number | number[] }
  timeout?: string
  retry?: number | PipelineRetry
  tags?: string[]
  interruptible?: boolean
  resource_group?: string
  coverage?: string
  id_tokens?: Record<string, { aud: string | string[] }>
}

/**
 * The `default:` keyword — settings every job inherits unless it overrides them.
 */
export interface PipelineDefault {
  image?: PipelineImage
  services?: PipelineService[]
  before_script?: string[]
  after_script?: string[]
  cache?: PipelineCache | PipelineCache[]
  artifacts?: PipelineArtifacts
  interruptible?: boolean
  retry?: number | PipelineRetry
  tags?: string[]
  timeout?: string
}

/**
 * The `workflow:` keyword — decides whether a pipeline is created at all.
 */
export interface PipelineWorkflow {
  name?: string
  rules?: PipelineRule[]
}

/**
 * An `include:` entry pulling configuration from another file.
 */
export type PipelineInclude =
  | string
  | { local: string }
  | { project: string; file: string | string[]; ref?: string }
  | { remote: string }
  | { template: string }
  | { component: string; inputs?: Record<string, string | number | boolean> }

/**
 * A complete `.gitlab-ci.yml` document. Jobs live under `jobs` here (type
 * safety, no collisions with global keywords) and are written as top-level
 * keys by `toYAML()`/`generatePipeline()`.
 */
export interface PipelineConfig {
  include?: PipelineInclude[]
  workflow?: PipelineWorkflow
  stages?: string[]
  variables?: PipelineVariables
  default?: PipelineDefault
  jobs: Record<string, PipelineJob>
}

/**
 * Options shared by every factory that emits Node.js jobs.
 */
export interface NodeJobOptions {
  /** Package manager (default: `'npm'`). */
  packageManager?: PackageManager
  /** Node.js image tag for `node:<version>` (default: `'24'`). Ignored when `image` is set. */
  nodeVersion?: string
  /** pnpm major/version installed globally when `packageManager` is `'pnpm'` (default: `'10'`). */
  pnpmVersion?: string
  /** Full image override for Node.js jobs (e.g. a private mirror of `node:24`). */
  image?: string
}

/**
 * Postgres service settings (credentials are throwaway, test-only values).
 */
export interface PostgresServiceOptions {
  /** Image (default: `'postgres:16'`). */
  image?: string
  /** Database user (default: `'molecule'`). */
  user?: string
  /** Database password (default: `'molecule'`). */
  password?: string
  /** Database name (default: `'app_test'`). */
  database?: string
}

/**
 * Redis service settings.
 */
export interface RedisServiceOptions {
  /** Image (default: `'redis:7'`). */
  image?: string
}

/**
 * A service container plus the connection variables the job needs to reach it.
 */
export interface ServiceConnection {
  service: Exclude<PipelineService, string>
  variables: Record<string, string>
}

/**
 * Test job settings for {@link ProjectCiOptions.test}.
 */
export interface TestJobOptions {
  /** Test command (default: `npm test` / `pnpm test`). */
  command?: string
  /** JUnit XML path(s) the test command writes — shown in the MR test summary. */
  junit?: string | string[]
  /** Cobertura/JaCoCo coverage report for MR diff coverage. */
  coverageReport?: { format: 'cobertura' | 'jacoco'; path: string }
  /** Regex (wrapped in `/…/`) extracting the total coverage % from the job log. */
  coverage?: string
}

/**
 * Build job settings for {@link ProjectCiOptions.build}.
 */
export interface BuildJobOptions {
  /** Build command (default: `npm run build` / `pnpm run build`). */
  command?: string
  /** Paths kept as artifacts (a `pages` deploy adds its `publicDir` automatically). */
  artifacts?: string[]
  /** Artifact lifetime (default: `'1 week'`). */
  expireIn?: string
}

/**
 * Which pipelines a deploy job joins: default-branch pushes, tag pushes, or both.
 */
export type DeployTrigger = 'default-branch' | 'tags' | 'default-branch-and-tags'

/**
 * Trigger settings shared by every deploy target.
 */
export interface DeployTriggerOptions {
  /** Pipelines that deploy (default: `'default-branch'`). */
  on?: DeployTrigger
  /** Literal branch name instead of the project's default branch (`$CI_DEFAULT_BRANCH`). */
  branch?: string
  /** RE2 regex (no slashes) a tag must match, e.g. `'^v\\d+\\.\\d+\\.\\d+$'`. */
  tagRegex?: string
  /**
   * Manual production gate: the job waits for a click on "Run" and the
   * pipeline shows as blocked until then (`when: manual` + `allow_failure: false`).
   */
  manual?: boolean
}

/**
 * Settings shared by deploy targets that own an environment.
 */
export interface DeployEnvironmentOptions extends DeployTriggerOptions {
  /** Environment name (letters, digits, spaces, `-`, `_`, `/`), e.g. `'production'`. */
  environment: string
  /** Environment URL shown in GitLab's Environments page and MR widget. */
  url?: string
  /** Deployment tier (GitLab infers it from the name when omitted). */
  tier?: DeploymentTier
  /** Resource group serializing deploys (default: the environment name). */
  resourceGroup?: string
}

/**
 * Deploy to Fly.io with `flyctl deploy --remote-only` (the image builds on
 * Fly's amd64 builders, so the runner's architecture never matters).
 */
export interface FlyDeployOptions extends DeployEnvironmentOptions {
  target: 'fly'
  /** Fly app name (default: the `app` in the fly.toml). */
  app?: string
  /** Path to the fly.toml (default: `fly.toml` in `directory`). */
  config?: string
  /** Directory holding the Dockerfile and fly.toml (default: repository root). */
  directory?: string
  /** flyctl version to install (default: latest). */
  flyctlVersion?: string
  /** CI/CD variable holding the Fly deploy token (default: `'FLY_API_TOKEN'`). */
  tokenVariable?: string
  /** Image for the deploy job (default: `'alpine:3'`; a custom image must provide `curl`). */
  image?: string
}

/**
 * Credentials of a container registry other than the project's GitLab registry.
 */
export interface ContainerRegistryOptions {
  /** Registry host, e.g. `'ghcr.io'`, `'registry.fly.io'`, `'https://index.docker.io/v1/'`. */
  host: string
  /** CI/CD variable holding the registry user name. */
  userVariable: string
  /** CI/CD variable holding the registry password/token. */
  passwordVariable: string
}

/**
 * Build a container image from a Dockerfile and push it — with Docker-in-Docker
 * (`'docker'`, needs privileged runners) or kaniko (`'kaniko'`, unprivileged).
 * Pushes `:<short sha>`, `:<environment>` and, in tag pipelines, `:<git tag>`.
 */
export interface ContainerDeployOptions extends DeployEnvironmentOptions {
  target: 'docker' | 'kaniko'
  /** Image repository (default: `$CI_REGISTRY_IMAGE`; required with `registry`). */
  imageName?: string
  /** Build context relative to the repository root (default: `'.'`). */
  context?: string
  /** Dockerfile path relative to the repository root (default: `'Dockerfile'`). */
  dockerfile?: string
  /** CI/CD variable names passed as `--build-arg NAME=$NAME`. */
  buildArgs?: string[]
  /** External registry (default: the project's GitLab Container Registry). */
  registry?: ContainerRegistryOptions
  /** Docker CLI/daemon major version for `'docker'` (default: `'28'`). */
  dockerVersion?: string
  /** Kaniko executor image for `'kaniko'` (must be a `debug` variant with a shell). */
  kanikoImage?: string
}

/**
 * Publish a static site with GitLab Pages: a job named `pages` copies the
 * build output into `public/` and uploads it as the Pages artifact.
 */
export interface PagesDeployOptions extends DeployTriggerOptions {
  target: 'pages'
  /** Build output directory (default: `'dist'`). */
  publicDir?: string
  /** Optional environment name for the Pages deployment. */
  environment?: string
  /** Environment URL (your Pages URL). */
  url?: string
  /** Deployment tier. */
  tier?: DeploymentTier
}

/**
 * A deploy target for {@link ProjectCiOptions.deploy} / `deployJob()`.
 */
export type DeployOptions = FlyDeployOptions | ContainerDeployOptions | PagesDeployOptions

/**
 * Feature toggles for `pipelines.projectCi()` — one options object describes
 * every project shape (full-stack API + app, static app, services, deploys).
 */
export interface ProjectCiOptions extends NodeJobOptions {
  /** Run the test job across several Node.js versions (`parallel:matrix`). */
  nodeVersions?: string[]
  /** `lint` job running the `lint` script (default: `true`). */
  lint?: boolean
  /** `typecheck` job running the `typecheck` script (default: `true`). */
  typecheck?: boolean
  /** `test` job (default: `true`). */
  test?: boolean | TestJobOptions
  /** `build` job (default: `true`). */
  build?: boolean | BuildJobOptions
  /** Postgres service + `db:setup` migrations before tests (`DATABASE_URL` is set). */
  database?: boolean | PostgresServiceOptions
  /** Redis service (`REDIS_URL` is set). */
  redis?: boolean | RedisServiceOptions
  /** Playwright E2E job running the `test:e2e` script. */
  e2e?: boolean
  /** Deploy jobs (environment-scoped, default-branch/tag rules, optional manual gate). */
  deploy?: DeployOptions | DeployOptions[]
  /** Runner tags every job requires (written to `default:tags`). */
  runnerTags?: string[]
}

/**
 * Options for `pipelines.integrationTests()`.
 */
export interface IntegrationTestsOptions extends NodeJobOptions {
  /** Postgres overrides (defaults: user/password/database `test`). */
  database?: PostgresServiceOptions
  /** Redis overrides. */
  redis?: RedisServiceOptions
}

/**
 * Options for `pipelines.release()`.
 */
export interface ReleaseOptions extends NodeJobOptions {
  /**
   * `'token'` (default) writes an auth line reading `$NPM_TOKEN` into `.npmrc`;
   * `'trusted-publishing'` uses npm OIDC trusted publishing (no stored token).
   */
  auth?: 'token' | 'trusted-publishing'
  /** RE2 regex (no slashes) release tags must match (default: `'^v'`). */
  tagRegex?: string
  /** CI/CD variable holding the npm token for `auth: 'token'` (default: `'NPM_TOKEN'`). */
  tokenVariable?: string
  /** npm access level (default: `'public'`). */
  access?: 'public' | 'restricted'
}
