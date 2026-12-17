/**
 * Tests for deploy job generation: Fly.io, Docker-in-Docker, kaniko and
 * GitLab Pages — naming, environments, rules, scripts and input validation.
 */

import { describe, expect, it } from 'vitest'

import type { DeployOptions, PipelineEnvironment } from '../index.js'
import { DEFAULT_DOCKER_VERSION, DEFAULT_KANIKO_IMAGE, deployJob } from '../index.js'

/**
 * Reads the object form of an environment.
 *
 * @param environment - Environment field.
 * @returns The object form.
 */
const envObject = (
  environment: PipelineEnvironment | undefined,
): Exclude<PipelineEnvironment, string> => {
  if (typeof environment !== 'object') throw new Error('expected an environment object')
  return environment
}

describe('deployJob — fly', () => {
  it('creates an environment-scoped, serialized, non-interruptible deploy on the default branch', () => {
    const { name, job } = deployJob({
      target: 'fly',
      environment: 'staging',
      app: 'my-app-staging',
    })
    expect(name).toBe('deploy-staging')
    expect(job.stage).toBe('deploy')
    expect(job.image).toBe('alpine:3')
    expect(envObject(job.environment).name).toBe('staging')
    expect(job.resource_group).toBe('staging')
    expect(job.interruptible).toBe(false)
    expect(job.rules).toEqual([{ if: '$CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH' }])
    expect(job.script).toEqual([
      expect.stringContaining('if [ -z "${FLY_API_TOKEN:-}" ]'),
      'apk add --no-cache curl',
      'curl -fsSL https://fly.io/install.sh | sh',
      '"$HOME/.fly/bin/flyctl" deploy --remote-only --app my-app-staging',
    ])
  })

  it('supports directory, config, flyctl version, url, tier, resource group and a manual tag gate', () => {
    const { name, job } = deployJob({
      target: 'fly',
      environment: 'production',
      app: 'my-app',
      directory: './api/',
      config: 'api/fly.production.toml',
      flyctlVersion: '0.3.209',
      url: 'https://my-app.fly.dev',
      tier: 'production',
      resourceGroup: 'fly-production',
      on: 'tags',
      tagRegex: '^v\\d+',
      manual: true,
    })
    expect(name).toBe('deploy-production')
    expect(job.environment).toEqual({
      name: 'production',
      url: 'https://my-app.fly.dev',
      deployment_tier: 'production',
    })
    expect(job.resource_group).toBe('fly-production')
    expect(job.rules).toEqual([
      { if: '$CI_COMMIT_TAG =~ /^v\\d+/', when: 'manual', allow_failure: false },
    ])
    expect(job.script).toContain('curl -fsSL https://fly.io/install.sh | sh -s -- 0.3.209')
    expect(job.script?.at(-1)).toBe(
      '"$HOME/.fly/bin/flyctl" deploy api --remote-only --config api/fly.production.toml --app my-app',
    )
  })

  it('maps a custom token variable onto FLY_API_TOKEN and checks the custom one', () => {
    const { job } = deployJob({
      target: 'fly',
      environment: 'production',
      tokenVariable: 'FLY_TOKEN_PROD',
    })
    expect(job.script?.[0]).toContain('${FLY_TOKEN_PROD:-}')
    expect(job.script?.at(-1)).toBe(
      'FLY_API_TOKEN="$FLY_TOKEN_PROD" "$HOME/.fly/bin/flyctl" deploy --remote-only',
    )
  })

  it('skips the apk install when a custom image is given', () => {
    const { job } = deployJob({ target: 'fly', environment: 'staging', image: 'node:24' })
    expect(job.image).toBe('node:24')
    expect(job.script).not.toContain('apk add --no-cache curl')
  })

  it('shell-quotes unusual paths', () => {
    const { job } = deployJob({ target: 'fly', environment: 'staging', config: 'my config.toml' })
    expect(job.script?.at(-1)).toContain("--config 'my config.toml'")
  })

  it('rejects invalid Fly inputs', () => {
    const base = { target: 'fly', environment: 'staging' } as const
    expect(() => deployJob({ ...base, app: 'My_App' })).toThrow('fly app must be')
    expect(() => deployJob({ ...base, flyctlVersion: '1; echo' })).toThrow('flyctlVersion')
    expect(() => deployJob({ ...base, tokenVariable: 'FLY-TOKEN' })).toThrow('tokenVariable')
    expect(() => deployJob({ ...base, config: '/etc/fly.toml' })).toThrow('fly config')
    expect(() => deployJob({ ...base, directory: '../other' })).toThrow('fly directory')
    expect(() => deployJob({ ...base, image: 'bad image' })).toThrow('fly image')
    expect(() => deployJob({ ...base, url: 'not a url' })).toThrow('environment url')
    expect(() => deployJob({ ...base, environment: 'review/$CI_COMMIT_REF_SLUG' })).toThrow(
      'deploy environment',
    )
    expect(() => deployJob({ ...base, resourceGroup: '' })).toThrow('resourceGroup')
  })
})

describe('deployJob — docker (Docker-in-Docker)', () => {
  it('builds and pushes to the GitLab registry with TLS-enabled dind', () => {
    const { name, job } = deployJob({ target: 'docker', environment: 'production' })
    expect(name).toBe('deploy-production')
    expect(job.image).toBe(`docker:${DEFAULT_DOCKER_VERSION}-cli`)
    expect(job.services).toEqual([
      { name: `docker:${DEFAULT_DOCKER_VERSION}-dind`, alias: 'docker' },
    ])
    expect(job.variables).toEqual({
      DOCKER_HOST: 'tcp://docker:2376',
      DOCKER_TLS_CERTDIR: '/certs',
      DOCKER_TLS_VERIFY: '1',
      DOCKER_CERT_PATH: '/certs/client',
      CONTAINER_IMAGE: '$CI_REGISTRY_IMAGE',
    })
    expect(job.before_script).toEqual([
      `printf '%s' "$CI_REGISTRY_PASSWORD" | docker login "$CI_REGISTRY" --username "$CI_REGISTRY_USER" --password-stdin`,
    ])
    expect(job.script).toEqual([
      'docker build --pull --file Dockerfile --tag "$CONTAINER_IMAGE:$CI_COMMIT_SHORT_SHA" .',
      'docker tag "$CONTAINER_IMAGE:$CI_COMMIT_SHORT_SHA" "$CONTAINER_IMAGE:production"',
      expect.stringContaining('if [ -n "${CI_COMMIT_TAG:-}" ]; then docker tag'),
      'docker push --all-tags "$CONTAINER_IMAGE"',
    ])
  })

  it('supports an external registry, image name, context, dockerfile, build args and docker version', () => {
    const { job } = deployJob({
      target: 'docker',
      environment: 'staging',
      imageName: 'ghcr.io/acme/api',
      registry: { host: 'ghcr.io', userVariable: 'GHCR_USER', passwordVariable: 'GHCR_TOKEN' },
      context: 'api',
      dockerfile: 'api/Dockerfile.prod',
      buildArgs: ['VITE_API_URL', 'SENTRY_RELEASE'],
      dockerVersion: '27',
    })
    expect(job.image).toBe('docker:27-cli')
    expect(job.variables?.CONTAINER_IMAGE).toBe('ghcr.io/acme/api')
    expect(job.before_script?.[0]).toContain('${GHCR_USER:-}')
    expect(job.before_script?.[1]).toContain('${GHCR_TOKEN:-}')
    expect(job.before_script?.[2]).toBe(
      `printf '%s' "$GHCR_TOKEN" | docker login ghcr.io --username "$GHCR_USER" --password-stdin`,
    )
    expect(job.script?.[0]).toBe(
      'docker build --pull --build-arg "VITE_API_URL=$VITE_API_URL" --build-arg "SENTRY_RELEASE=$SENTRY_RELEASE"' +
        ' --file api/Dockerfile.prod --tag "$CONTAINER_IMAGE:$CI_COMMIT_SHORT_SHA" api',
    )
  })

  it('allows CI/CD variable references in the image name', () => {
    const { job } = deployJob({
      target: 'docker',
      environment: 'staging',
      imageName: '$CI_REGISTRY_IMAGE/api',
    })
    expect(job.variables?.CONTAINER_IMAGE).toBe('$CI_REGISTRY_IMAGE/api')
  })

  it('rejects invalid container inputs', () => {
    const base = { target: 'docker', environment: 'staging' } as const
    expect(() => deployJob({ ...base, imageName: 'Acme/API' })).toThrow('imageName must be')
    expect(() => deployJob({ ...base, imageName: 'acme/api with space' })).toThrow(
      'imageName must be',
    )
    expect(() =>
      deployJob({
        ...base,
        registry: { host: 'ghcr.io', userVariable: 'U', passwordVariable: 'P' },
      }),
    ).toThrow('imageName is required with registry')
    expect(() =>
      deployJob({
        ...base,
        imageName: 'x/y',
        registry: { host: 'ghcr.io; rm', userVariable: 'U', passwordVariable: 'P' },
      }),
    ).toThrow('registry.host')
    expect(() =>
      deployJob({
        ...base,
        imageName: 'x/y',
        registry: { host: 'ghcr.io', userVariable: 'U-1', passwordVariable: 'P' },
      }),
    ).toThrow('registry.userVariable')
    expect(() => deployJob({ ...base, buildArgs: ['NOT-VALID'] })).toThrow('buildArgs entry')
    expect(() => deployJob({ ...base, dockerVersion: '28 dind' })).toThrow('dockerVersion')
    expect(() => deployJob({ ...base, dockerfile: '../Dockerfile' })).toThrow(
      'container dockerfile',
    )
    expect(() => deployJob({ ...base, context: '/' })).toThrow('container context')
  })
})

describe('deployJob — kaniko', () => {
  it('builds without privileges and writes registry auth for the GitLab registry', () => {
    const { name, job } = deployJob({
      target: 'kaniko',
      environment: 'production',
      on: 'default-branch-and-tags',
    })
    expect(name).toBe('deploy-production')
    expect(job.image).toEqual({ name: DEFAULT_KANIKO_IMAGE, entrypoint: [''] })
    expect(job.services).toBeUndefined()
    expect(job.variables).toEqual({ CONTAINER_IMAGE: '$CI_REGISTRY_IMAGE' })
    expect(job.rules).toEqual([
      { if: '$CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH' },
      { if: '$CI_COMMIT_TAG' },
    ])
    expect(job.script?.[0]).toBe('mkdir -p /kaniko/.docker')
    expect(job.script?.[1]).toContain('\\"$CI_REGISTRY\\"')
    expect(job.script?.[1]).toContain(
      `printf '%s:%s' "$CI_REGISTRY_USER" "$CI_REGISTRY_PASSWORD" | base64`,
    )
    expect(job.script?.at(-1)).toBe(
      '/kaniko/executor --context "$CI_PROJECT_DIR" --dockerfile "$CI_PROJECT_DIR"/Dockerfile $KANIKO_DESTINATIONS',
    )
  })

  it('supports a sub-directory context, build args, an external registry and a pinned image', () => {
    const { job } = deployJob({
      target: 'kaniko',
      environment: 'staging',
      imageName: 'registry.example.com/acme/web',
      registry: {
        host: 'registry.example.com',
        userVariable: 'REG_USER',
        passwordVariable: 'REG_PASS',
      },
      context: 'app',
      dockerfile: 'app/Dockerfile',
      buildArgs: ['VITE_API_URL'],
      kanikoImage: 'registry.example.com/kaniko:1.0-debug',
    })
    expect(job.image).toEqual({ name: 'registry.example.com/kaniko:1.0-debug', entrypoint: [''] })
    expect(job.script?.slice(0, 2).join('\n')).toContain('${REG_USER:-}')
    expect(job.script?.find((line) => line.startsWith('echo'))).toContain(
      '\\"registry.example.com\\"',
    )
    expect(job.script?.at(-1)).toBe(
      '/kaniko/executor --context "$CI_PROJECT_DIR"/app --dockerfile "$CI_PROJECT_DIR"/app/Dockerfile' +
        ' --build-arg "VITE_API_URL=$VITE_API_URL" $KANIKO_DESTINATIONS',
    )
  })

  it('rejects an invalid kaniko image', () => {
    expect(() => deployJob({ target: 'kaniko', environment: 'x', kanikoImage: 'a b' })).toThrow(
      'kanikoImage',
    )
  })
})

describe('deployJob — pages', () => {
  it('creates the job GitLab Pages requires: named pages, uploading public/', () => {
    const { name, job } = deployJob({ target: 'pages' })
    expect(name).toBe('pages')
    expect(job.stage).toBe('deploy')
    expect(job.needs).toEqual([{ job: 'build', artifacts: true }])
    expect(job.script).toEqual(['rm -rf public', 'cp -r dist public'])
    expect(job.artifacts).toEqual({ paths: ['public'] })
    expect(job.environment).toBeUndefined()
    expect(job.rules).toEqual([{ if: '$CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH' }])
  })

  it('supports a custom build job, publicDir, environment and manual gate', () => {
    const { job } = deployJob(
      {
        target: 'pages',
        publicDir: 'app/dist/',
        environment: 'production',
        url: 'https://acme.gitlab.io',
        manual: true,
      },
      { buildJob: 'build-app' },
    )
    expect(job.needs).toEqual([{ job: 'build-app', artifacts: true }])
    expect(job.script).toEqual(['rm -rf public', 'cp -r app/dist public'])
    expect(job.environment).toEqual({
      name: 'production',
      url: 'https://acme.gitlab.io',
      deployment_tier: undefined,
    })
    expect(job.rules?.[0]).toMatchObject({ when: 'manual', allow_failure: false })
  })

  it('publishes an existing public/ directory without copying it onto itself', () => {
    expect(deployJob({ target: 'pages', publicDir: 'public' }).job.script).toEqual([
      'test -d public',
    ])
  })

  it('rejects invalid Pages inputs', () => {
    expect(() => deployJob({ target: 'pages', publicDir: '.' })).toThrow('not the repository root')
    expect(() => deployJob({ target: 'pages', publicDir: '../site' })).toThrow('pages publicDir')
    expect(() => deployJob({ target: 'pages', url: 'https://x.io' })).toThrow(
      'need an environment name',
    )
  })
})

describe('deployJob — unknown targets', () => {
  it('rejects unknown targets and non-object options from JavaScript callers', () => {
    expect(() =>
      deployJob({ target: 'heroku', environment: 'x' } as unknown as DeployOptions),
    ).toThrow('deploy target must be "fly", "docker", "kaniko" or "pages", got "heroku"')
    expect(() => deployJob(null as unknown as DeployOptions)).toThrow(
      'deploy options must be an object',
    )
  })
})
