/**
 * Tests for the reusable building blocks: scripts, caches, services, rules,
 * the `.node` template, and the input guards behind them.
 */

import { describe, expect, it } from 'vitest'

import type { PackageManager } from '../index.js'
import {
  commonCache,
  commonRules,
  commonScripts,
  commonServices,
  DEFAULT_NODE_VERSION,
  NODE_TEMPLATE_JOB,
  nodeJobTemplate,
  STANDARD_STAGES,
} from '../index.js'
import {
  assertBranchName,
  assertEnvironmentName,
  assertImageTag,
  assertRelativePath,
  assertVariableName,
  resolvePackageManager,
  shellQuote,
  slug,
  toRegexLiteral,
} from '../pipelines/guards.js'

describe('constants', () => {
  it('exposes the stage order, template name and default Node.js version', () => {
    expect(STANDARD_STAGES).toEqual(['lint', 'test', 'build', 'deploy'])
    expect(NODE_TEMPLATE_JOB).toBe('.node')
    expect(DEFAULT_NODE_VERSION).toBe('24')
  })
})

describe('commonScripts', () => {
  it('installs npm dependencies with a project-local download cache', () => {
    expect(commonScripts.install()).toEqual(['npm ci --cache .npm --prefer-offline'])
    expect(commonScripts.install('npm')).toEqual(['npm ci --cache .npm --prefer-offline'])
  })

  it('installs pnpm with npm (no corepack) and keeps the store in the project', () => {
    expect(commonScripts.install('pnpm')).toEqual([
      'npm install --global pnpm@10',
      'pnpm config set store-dir .pnpm-store',
      'pnpm install --frozen-lockfile',
    ])
    expect(commonScripts.install('pnpm', { pnpmVersion: '9.15.0' })[0]).toBe(
      'npm install --global pnpm@9.15.0',
    )
  })

  it('rejects a pnpm version that is not a plain version token', () => {
    expect(() => commonScripts.install('pnpm', { pnpmVersion: '10; rm -rf /' })).toThrow(
      'pnpmVersion',
    )
  })

  it('runs package scripts with the chosen package manager', () => {
    expect(commonScripts.run('lint')).toBe('npm run lint')
    expect(commonScripts.run('lint', 'pnpm')).toBe('pnpm run lint')
    expect(commonScripts.build()).toBe('npm run build')
    expect(commonScripts.test()).toBe('npm test')
    expect(commonScripts.test('pnpm')).toBe('pnpm test')
    expect(commonScripts.lint()).toBe('npm run lint')
    expect(commonScripts.typecheck()).toBe('npm run typecheck')
    expect(commonScripts.migrate()).toBe('npm run db:setup')
    expect(commonScripts.installPlaywright()).toBe('npx playwright install --with-deps chromium')
    expect(commonScripts.installPlaywright('pnpm')).toBe(
      'pnpm exec playwright install --with-deps chromium',
    )
  })

  it('rejects an unknown package manager passed from JavaScript', () => {
    expect(() => commonScripts.install('yarn' as PackageManager)).toThrow(
      'packageManager must be "npm" or "pnpm"',
    )
    expect(() => commonScripts.run('x', 'bun' as PackageManager)).toThrow('packageManager')
  })

  it('builds variable guards that explain the protected-variable trap', () => {
    const [guard] = commonScripts.requireVariables(['FLY_API_TOKEN'])
    expect(guard).toContain('if [ -z "${FLY_API_TOKEN:-}" ]')
    expect(guard).toContain('Settings > CI/CD > Variables')
    expect(guard).toContain('protected variables are empty on unprotected refs')
    expect(guard).toContain('exit 1')
    expect(commonScripts.requireVariables(['A', 'B'])).toHaveLength(2)
    expect(() => commonScripts.requireVariables(['BAD-NAME'])).toThrow('required variable')
  })
})

describe('commonCache', () => {
  it('caches the npm download cache keyed on package-lock.json', () => {
    expect(commonCache.node()).toEqual({ key: { files: ['package-lock.json'] }, paths: ['.npm/'] })
  })

  it('caches the pnpm store keyed on pnpm-lock.yaml', () => {
    expect(commonCache.node('pnpm')).toEqual({
      key: { files: ['pnpm-lock.yaml'] },
      paths: ['.pnpm-store/'],
    })
  })
})

describe('commonServices', () => {
  it('starts Postgres under the alias the DATABASE_URL points at', () => {
    const postgres = commonServices.postgres()
    expect(postgres.service).toEqual({
      name: 'postgres:16',
      alias: 'postgres',
      variables: {
        POSTGRES_USER: 'molecule',
        POSTGRES_PASSWORD: 'molecule',
        POSTGRES_DB: 'app_test',
      },
    })
    expect(postgres.variables).toEqual({
      DATABASE_URL: 'postgres://' + 'molecule:molecule' + '@postgres:5432/app_test',
    })
  })

  it('URL-encodes credentials and escapes $ for GitLab variable expansion', () => {
    const postgres = commonServices.postgres({
      user: 'app',
      password: 'p@ss$word/1',
      database: 'db',
      image: 'postgres:17',
    })
    expect(postgres.service.name).toBe('postgres:17')
    expect(postgres.service.variables?.POSTGRES_PASSWORD).toBe('p@ss$$word/1')
    expect(postgres.variables.DATABASE_URL).toBe(
      'postgres://' + 'app:p%40ss%24word%2F1' + '@postgres:5432/db',
    )
  })

  it('rejects empty or multi-line Postgres settings', () => {
    expect(() => commonServices.postgres({ password: '' })).toThrow('database.password')
    expect(() => commonServices.postgres({ user: 'a\nb' })).toThrow('database.user')
  })

  it('starts Redis under the alias the REDIS_URL points at', () => {
    expect(commonServices.redis()).toEqual({
      service: { name: 'redis:7', alias: 'redis' },
      variables: { REDIS_URL: 'redis://redis:6379' },
    })
    expect(commonServices.redis({ image: 'redis:8-alpine' }).service.name).toBe('redis:8-alpine')
    expect(() => commonServices.redis({ image: '' })).toThrow('redis.image')
  })
})

describe('commonRules', () => {
  it('standardWorkflow avoids duplicate branch + MR pipelines and keeps tag pipelines', () => {
    expect(commonRules.standardWorkflow()).toEqual({
      rules: [
        { if: '$CI_PIPELINE_SOURCE == "merge_request_event"' },
        { if: '$CI_COMMIT_BRANCH && $CI_OPEN_MERGE_REQUESTS', when: 'never' },
        { if: '$CI_COMMIT_BRANCH' },
        { if: '$CI_COMMIT_TAG' },
      ],
    })
  })

  it('builds branch, default-branch, MR and tag rules', () => {
    expect(commonRules.mergeRequests()).toEqual({
      if: '$CI_PIPELINE_SOURCE == "merge_request_event"',
    })
    expect(commonRules.defaultBranch()).toEqual({ if: '$CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH' })
    expect(commonRules.branch('release/2.x')).toEqual({ if: '$CI_COMMIT_BRANCH == "release/2.x"' })
    expect(commonRules.tags()).toEqual({ if: '$CI_COMMIT_TAG' })
    expect(commonRules.tags('^v\\d+\\.\\d+')).toEqual({ if: '$CI_COMMIT_TAG =~ /^v\\d+\\.\\d+/' })
  })

  it('escapes slashes inside tag regexes', () => {
    expect(commonRules.tags('^release/v1').if).toBe('$CI_COMMIT_TAG =~ /^release\\/v1/')
    expect(commonRules.tags('^a\\/b').if).toBe('$CI_COMMIT_TAG =~ /^a\\/b/')
  })

  it('rejects branch names that would break the expression', () => {
    expect(() => commonRules.branch('main" || "x')).toThrow('branch')
    expect(() => commonRules.branch('')).toThrow('branch')
  })

  describe('deploy', () => {
    it('defaults to default-branch pushes, deploying automatically', () => {
      expect(commonRules.deploy()).toEqual([{ if: '$CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH' }])
    })

    it('adds the manual production gate that blocks the pipeline', () => {
      expect(commonRules.deploy({ manual: true })).toEqual([
        { if: '$CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH', when: 'manual', allow_failure: false },
      ])
    })

    it('supports tags, a tag regex, a named branch, and both triggers', () => {
      expect(commonRules.deploy({ on: 'tags' })).toEqual([{ if: '$CI_COMMIT_TAG' }])
      expect(commonRules.deploy({ on: 'tags', tagRegex: '^v' })).toEqual([
        { if: '$CI_COMMIT_TAG =~ /^v/' },
      ])
      expect(commonRules.deploy({ branch: 'production' })).toEqual([
        { if: '$CI_COMMIT_BRANCH == "production"' },
      ])
      expect(commonRules.deploy({ on: 'default-branch-and-tags', manual: true })).toEqual([
        { if: '$CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH', when: 'manual', allow_failure: false },
        { if: '$CI_COMMIT_TAG', when: 'manual', allow_failure: false },
      ])
    })

    it('rejects contradictory triggers instead of silently never deploying', () => {
      expect(() => commonRules.deploy({ on: 'tags', branch: 'main' })).toThrow(
        '"branch" is set but "on" is "tags"',
      )
      expect(() => commonRules.deploy({ tagRegex: '^v' })).toThrow(
        '"tagRegex" is set but "on" is "default-branch"',
      )
      expect(() => commonRules.deploy({ on: 'always' as 'tags' })).toThrow('deploy "on" must be')
    })
  })
})

describe('nodeJobTemplate', () => {
  it('builds the hidden template with image, cache, install and interruptible', () => {
    expect(nodeJobTemplate()).toEqual({
      image: 'node:24',
      cache: { key: { files: ['package-lock.json'] }, paths: ['.npm/'] },
      before_script: ['npm ci --cache .npm --prefer-offline'],
      interruptible: true,
    })
  })

  it('honors nodeVersion, image and pnpm', () => {
    expect(nodeJobTemplate({ nodeVersion: '22-bookworm' }).image).toBe('node:22-bookworm')
    expect(nodeJobTemplate({ image: 'registry.example.com/node:24' }).image).toBe(
      'registry.example.com/node:24',
    )
    const pnpm = nodeJobTemplate({ packageManager: 'pnpm', pnpmVersion: '9' })
    expect(pnpm.cache).toEqual({ key: { files: ['pnpm-lock.yaml'] }, paths: ['.pnpm-store/'] })
    expect(pnpm.before_script?.[0]).toBe('npm install --global pnpm@9')
  })

  it('rejects invalid versions and images', () => {
    expect(() => nodeJobTemplate({ nodeVersion: '24 && curl evil' })).toThrow('nodeVersion')
    expect(() => nodeJobTemplate({ image: 'node 24' })).toThrow('image must be')
    expect(() => nodeJobTemplate({ image: '' })).toThrow('image must be')
  })
})

describe('guards', () => {
  it('assertImageTag accepts Docker tags only', () => {
    expect(assertImageTag('24.11.1-alpine', 'x')).toBe('24.11.1-alpine')
    for (const bad of ['', '-1', 'a b', 'a:b', 'x'.repeat(129)])
      expect(() => assertImageTag(bad, 'x')).toThrow('x must be')
  })

  it('assertVariableName accepts CI/CD variable names only', () => {
    expect(assertVariableName('FLY_API_TOKEN', 'x')).toBe('FLY_API_TOKEN')
    for (const bad of ['', '1A', 'A-B', 'A B', '$A'])
      expect(() => assertVariableName(bad, 'x')).toThrow('x must be')
  })

  it('assertBranchName rejects quote/space injection', () => {
    expect(assertBranchName('feature/a.b_c-d', 'x')).toBe('feature/a.b_c-d')
    for (const bad of ['', '-x', 'a b', 'a"b', "a'b", 'a$b'])
      expect(() => assertBranchName(bad, 'x')).toThrow('x must be')
  })

  it('toRegexLiteral validates and escapes', () => {
    expect(toRegexLiteral('^v\\d+$', 'r')).toBe('/^v\\d+$/')
    expect(toRegexLiteral('a/b', 'r')).toBe('/a\\/b/')
    expect(toRegexLiteral('a\\/b', 'r')).toBe('/a\\/b/')
    expect(() => toRegexLiteral('', 'r')).toThrow('non-empty single-line')
    expect(() => toRegexLiteral('a\nb', 'r')).toThrow('non-empty single-line')
    expect(() => toRegexLiteral('(', 'r')).toThrow('not a valid regular expression')
    expect(() => toRegexLiteral('^v(?=1)', 'r')).toThrow('RE2')
    expect(() => toRegexLiteral('(a)\\1', 'r')).toThrow('RE2')
  })

  it('assertRelativePath normalizes and refuses to leave the repository', () => {
    expect(assertRelativePath('./dist/', 'p')).toBe('dist')
    expect(assertRelativePath('.', 'p')).toBe('.')
    expect(assertRelativePath('./', 'p')).toBe('.')
    expect(assertRelativePath('app/dist', 'p')).toBe('app/dist')
    for (const bad of ['', ' ', '/abs', 'C:\\x', '../up', 'a/../../b', 'a\nb']) {
      expect(() => assertRelativePath(bad, 'p')).toThrow('p must')
    }
  })

  it('assertEnvironmentName accepts GitLab environment names only', () => {
    expect(assertEnvironmentName('eu/production 2', 'e')).toBe('eu/production 2')
    for (const bad of [
      '',
      ' prod',
      'prod ',
      '/prod',
      'prod/',
      'review/$CI_COMMIT_REF_SLUG',
      'a.b',
      '___',
    ]) {
      expect(() => assertEnvironmentName(bad, 'e')).toThrow('e must be')
    }
  })

  it('resolvePackageManager defaults to npm', () => {
    expect(resolvePackageManager(undefined)).toBe('npm')
    expect(resolvePackageManager('pnpm')).toBe('pnpm')
  })

  it('shellQuote leaves safe words bare and single-quotes everything else', () => {
    expect(shellQuote('fly.production.toml')).toBe('fly.production.toml')
    expect(shellQuote('my dir')).toBe("'my dir'")
    expect(shellQuote("it's")).toBe("'it'\\''s'")
    expect(shellQuote('$(rm -rf /)')).toBe("'$(rm -rf /)'")
  })

  it('slug lowercases and dashes', () => {
    expect(slug('EU Production/2')).toBe('eu-production-2')
    expect(slug('--a__b--')).toBe('a-b')
  })
})
