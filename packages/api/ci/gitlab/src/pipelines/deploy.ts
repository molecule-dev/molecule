/**
 * Deploy job factories: Fly.io, container images (Docker-in-Docker or
 * kaniko), and GitLab Pages — each environment-scoped, rule-gated to the
 * default branch and/or tags, and optionally behind a manual gate.
 *
 * @module
 */

import { commonRules, commonScripts } from './building-blocks.js'
import {
  assertEnvironmentName,
  assertImageTag,
  assertRelativePath,
  assertVariableName,
  fail,
  shellQuote,
  slug,
} from './guards.js'
import type {
  ContainerDeployOptions,
  DeployEnvironmentOptions,
  DeployOptions,
  FlyDeployOptions,
  PagesDeployOptions,
  PipelineEnvironment,
  PipelineJob,
} from './types.js'

/**
 * A generated job and the top-level name it must be written under.
 */
export interface NamedJob {
  name: string
  job: PipelineJob
}

/**
 * Context a deploy job needs from the surrounding pipeline.
 */
export interface DeployJobContext {
  /** Job whose artifacts hold the build output (Pages only; default: `'build'`). */
  buildJob?: string
}

/** Default kaniko executor image (the `debug` variant ships the shell the runner needs). */
export const DEFAULT_KANIKO_IMAGE = 'gcr.io/kaniko-project/executor:debug'

/** Default Docker CLI/daemon major version for Docker-in-Docker builds. */
export const DEFAULT_DOCKER_VERSION = '28'

/**
 * Shell expression for the current git tag made safe as an image tag
 * (characters outside `[A-Za-z0-9_.-]` become `-`, e.g. `release/1.0` → `release-1.0`).
 */
const GIT_TAG_AS_IMAGE_TAG = `$(printf '%s' "$CI_COMMIT_TAG" | tr -c 'A-Za-z0-9_.-' '-')`

/**
 * Builds the `environment:` block.
 *
 * @param name - Environment name.
 * @param url - Optional environment URL.
 * @param tier - Optional deployment tier.
 * @returns The environment block.
 */
const environmentBlock = (
  name: string,
  url: string | undefined,
  tier: DeployEnvironmentOptions['tier'],
): PipelineEnvironment => {
  if (url !== undefined && (typeof url !== 'string' || !/^https?:\/\/\S+$/.test(url))) {
    fail(`environment url must be an http(s) URL without spaces, got ${JSON.stringify(url)}`)
  }
  return { name, url, deployment_tier: tier }
}

/**
 * Fields every environment-owning deploy job shares.
 *
 * @param options - Deploy options.
 * @returns Stage, environment, resource group, rules and `interruptible: false`.
 */
const environmentJobBase = (options: DeployEnvironmentOptions): PipelineJob => {
  const environment = assertEnvironmentName(options.environment, 'deploy environment')
  const resourceGroup = options.resourceGroup ?? environment
  if (typeof resourceGroup !== 'string' || resourceGroup === '' || /[\r\n]/.test(resourceGroup)) {
    fail('deploy resourceGroup must be a non-empty single-line string')
  }
  return {
    stage: 'deploy',
    environment: environmentBlock(environment, options.url, options.tier),
    resource_group: resourceGroup,
    rules: commonRules.deploy(options),
    interruptible: false,
  }
}

/**
 * Fly.io deploy job (`flyctl deploy --remote-only`).
 *
 * @param options - Fly options.
 * @returns The named job.
 */
const flyJob = (options: FlyDeployOptions): NamedJob => {
  const token = assertVariableName(options.tokenVariable ?? 'FLY_API_TOKEN', 'tokenVariable')
  const args = ['deploy']
  if (options.directory !== undefined) {
    const directory = assertRelativePath(options.directory, 'fly directory')
    if (directory !== '.') args.push(shellQuote(directory))
  }
  args.push('--remote-only')
  if (options.config !== undefined) {
    args.push('--config', shellQuote(assertRelativePath(options.config, 'fly config')))
  }
  if (options.app !== undefined) {
    if (typeof options.app !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(options.app)) {
      fail(
        `fly app must be a Fly app name (lowercase letters, digits, "-"), got ${JSON.stringify(options.app)}`,
      )
    }
    args.push('--app', options.app)
  }
  const version =
    options.flyctlVersion === undefined
      ? ''
      : ` -s -- ${assertImageTag(options.flyctlVersion, 'flyctlVersion')}`
  if (
    options.image !== undefined &&
    (typeof options.image !== 'string' || /\s/.test(options.image) || options.image === '')
  ) {
    fail(
      `fly image must be a non-empty image reference without whitespace, got ${JSON.stringify(options.image)}`,
    )
  }
  const tokenPrefix = token === 'FLY_API_TOKEN' ? '' : `FLY_API_TOKEN="$${token}" `
  return {
    name: `deploy-${slug(options.environment)}`,
    job: {
      stage: 'deploy',
      image: options.image ?? 'alpine:3',
      script: [
        ...commonScripts.requireVariables([token]),
        ...(options.image === undefined ? ['apk add --no-cache curl'] : []),
        `curl -fsSL https://fly.io/install.sh | sh${version}`,
        `${tokenPrefix}"$HOME/.fly/bin/flyctl" ${args.join(' ')}`,
      ],
      ...environmentJobBase(options),
    },
  }
}

/**
 * Checks an image repository reference: `$VAR` / `${VAR}` references are
 * allowed (GitLab expands them), literal parts must be lowercase.
 *
 * @param value - Repository reference, e.g. `'$CI_REGISTRY_IMAGE/api'`.
 * @returns The reference.
 */
const assertImageName = (value: string): string => {
  const literal =
    typeof value === 'string' ? value.replace(/\$\{?[A-Za-z_][A-Za-z0-9_]*\}?/g, '') : ''
  if (typeof value !== 'string' || value === '' || !/^[a-z0-9._/:-]*$/.test(literal)) {
    fail(
      `imageName must be a lowercase image repository (CI/CD variable references allowed), got ${JSON.stringify(value)}`,
    )
  }
  return value
}

/**
 * Container image build-and-push job (Docker-in-Docker or kaniko).
 *
 * @param options - Container options.
 * @returns The named job.
 */
const containerJob = (options: ContainerDeployOptions): NamedJob => {
  const registry = options.registry
  if (registry !== undefined) {
    if (typeof registry.host !== 'string' || !/^[A-Za-z0-9.:/_-]+$/.test(registry.host)) {
      fail(`registry.host must be a registry host, got ${JSON.stringify(registry.host)}`)
    }
    assertVariableName(registry.userVariable, 'registry.userVariable')
    assertVariableName(registry.passwordVariable, 'registry.passwordVariable')
    if (options.imageName === undefined) {
      fail(
        'imageName is required with registry ($CI_REGISTRY_IMAGE only names the GitLab registry)',
      )
    }
  }
  const imageName = assertImageName(options.imageName ?? '$CI_REGISTRY_IMAGE')
  const context = assertRelativePath(options.context ?? '.', 'container context')
  const dockerfile = assertRelativePath(options.dockerfile ?? 'Dockerfile', 'container dockerfile')
  const buildArgs = (options.buildArgs ?? [])
    .map((name) => ` --build-arg "${assertVariableName(name, 'buildArgs entry')}=$${name}"`)
    .join('')
  const envTag = slug(options.environment)
  const user = registry?.userVariable ?? 'CI_REGISTRY_USER'
  const password = registry?.passwordVariable ?? 'CI_REGISTRY_PASSWORD'
  const guards = registry ? commonScripts.requireVariables([user, password]) : []
  const base = environmentJobBase(options)
  const name = `deploy-${slug(options.environment)}`

  if (options.target === 'kaniko') {
    const kanikoImage = options.kanikoImage ?? DEFAULT_KANIKO_IMAGE
    if (typeof kanikoImage !== 'string' || kanikoImage === '' || /\s/.test(kanikoImage)) {
      fail(
        `kanikoImage must be an image reference without whitespace, got ${JSON.stringify(kanikoImage)}`,
      )
    }
    const host = registry?.host ?? '$CI_REGISTRY'
    const auth = `$(printf '%s:%s' "$${user}" "$${password}" | base64 | tr -d '\\n')`
    const contextArg =
      context === '.' ? '"$CI_PROJECT_DIR"' : `"$CI_PROJECT_DIR"/${shellQuote(context)}`
    return {
      name,
      job: {
        stage: 'deploy',
        image: { name: kanikoImage, entrypoint: [''] },
        variables: { CONTAINER_IMAGE: imageName },
        script: [
          ...guards,
          'mkdir -p /kaniko/.docker',
          `echo "{\\"auths\\":{\\"${host}\\":{\\"auth\\":\\"${auth}\\"}}}" > /kaniko/.docker/config.json`,
          `KANIKO_DESTINATIONS="--destination $CONTAINER_IMAGE:$CI_COMMIT_SHORT_SHA --destination $CONTAINER_IMAGE:${envTag}"`,
          `if [ -n "\${CI_COMMIT_TAG:-}" ]; then KANIKO_DESTINATIONS="$KANIKO_DESTINATIONS --destination $CONTAINER_IMAGE:${GIT_TAG_AS_IMAGE_TAG}"; fi`,
          `/kaniko/executor --context ${contextArg} --dockerfile "$CI_PROJECT_DIR"/${shellQuote(dockerfile)}${buildArgs} $KANIKO_DESTINATIONS`,
        ],
        ...base,
      },
    }
  }

  if (options.target !== 'docker') {
    fail(`container target must be "docker" or "kaniko", got ${JSON.stringify(options.target)}`)
  }
  const dockerVersion = assertImageTag(
    options.dockerVersion ?? DEFAULT_DOCKER_VERSION,
    'dockerVersion',
  )
  const loginHost = registry ? shellQuote(registry.host) : '"$CI_REGISTRY"'
  const shaRef = '"$CONTAINER_IMAGE:$CI_COMMIT_SHORT_SHA"'
  return {
    name,
    job: {
      stage: 'deploy',
      image: `docker:${dockerVersion}-cli`,
      services: [{ name: `docker:${dockerVersion}-dind`, alias: 'docker' }],
      variables: {
        DOCKER_HOST: 'tcp://docker:2376',
        DOCKER_TLS_CERTDIR: '/certs',
        DOCKER_TLS_VERIFY: '1',
        DOCKER_CERT_PATH: '/certs/client',
        CONTAINER_IMAGE: imageName,
      },
      before_script: [
        ...guards,
        `printf '%s' "$${password}" | docker login ${loginHost} --username "$${user}" --password-stdin`,
      ],
      script: [
        `docker build --pull${buildArgs} --file ${shellQuote(dockerfile)} --tag ${shaRef} ${shellQuote(context)}`,
        `docker tag ${shaRef} "$CONTAINER_IMAGE:${envTag}"`,
        `if [ -n "\${CI_COMMIT_TAG:-}" ]; then docker tag ${shaRef} "$CONTAINER_IMAGE:${GIT_TAG_AS_IMAGE_TAG}"; fi`,
        'docker push --all-tags "$CONTAINER_IMAGE"',
      ],
      ...base,
    },
  }
}

/**
 * GitLab Pages job — must be named `pages` and upload `public/`.
 *
 * @param options - Pages options.
 * @param context - Pipeline context (build job name).
 * @returns The named job.
 */
const pagesJob = (options: PagesDeployOptions, context: DeployJobContext): NamedJob => {
  const publicDir = assertRelativePath(options.publicDir ?? 'dist', 'pages publicDir')
  if (publicDir === '.')
    fail('pages publicDir must be the build output directory, not the repository root')
  const buildJob = context.buildJob ?? 'build'
  const environment =
    options.environment === undefined
      ? undefined
      : environmentBlock(
          assertEnvironmentName(options.environment, 'pages environment'),
          options.url,
          options.tier,
        )
  if (
    options.environment === undefined &&
    (options.url !== undefined || options.tier !== undefined)
  ) {
    fail('pages url/tier need an environment name (set pages "environment")')
  }
  return {
    name: 'pages',
    job: {
      stage: 'deploy',
      image: 'alpine:3',
      needs: [{ job: buildJob, artifacts: true }],
      script:
        publicDir === 'public'
          ? ['test -d public']
          : ['rm -rf public', `cp -r ${shellQuote(publicDir)} public`],
      artifacts: { paths: ['public'] },
      environment,
      rules: commonRules.deploy(options),
      interruptible: false,
    },
  }
}

/**
 * Creates the deploy job for one target, with the top-level name it must be
 * written under (`deploy-<environment>`, or `pages` for GitLab Pages).
 *
 * Required CI/CD variables (add them under Settings > CI/CD > Variables as
 * Masked + Protected, and protect the branches/tags that deploy): Fly needs
 * `FLY_API_TOKEN` (or `tokenVariable`); an external `registry` needs its
 * user/password variables; the GitLab registry and Pages need none.
 * Docker-in-Docker needs a privileged runner; use `'kaniko'` otherwise.
 *
 * @param options - The deploy target.
 * @param context - Pipeline context (the build job Pages copies from).
 * @returns The named deploy job.
 */
export const deployJob = (options: DeployOptions, context: DeployJobContext = {}): NamedJob => {
  if (typeof options !== 'object' || options === null) fail('deploy options must be an object')
  switch (options.target) {
    case 'fly':
      return flyJob(options)
    case 'docker':
    case 'kaniko':
      return containerJob(options)
    case 'pages':
      return pagesJob(options, context)
    default:
      return fail(
        `deploy target must be "fly", "docker", "kaniko" or "pages", got ${JSON.stringify((options as { target?: unknown }).target)}`,
      )
  }
}
