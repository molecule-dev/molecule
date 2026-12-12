/**
 * Runtime conformance workflows (Hono, NestJS) must be path-scoped on push/PR so unrelated
 * backend/frontend PRs do not burn Postgres runners and saturate GitHub Actions concurrency,
 * while keeping a daily schedule backstop and bounded job timeouts.
 */
import { readFileSync } from 'node:fs'
import { URL } from 'node:url'

import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

const RUNTIME_WORKFLOWS = [
  {
    file: 'hono-runtime.yml',
    mustIncludePaths: [
      '.github/workflows/hono-runtime.yml',
      'scripts/test-hono-runtime.mjs',
      'packages/api/infrastructure/bonds-default-hono/**',
      'packages/api/infrastructure/server-default-hono/**',
    ],
  },
  {
    file: 'nestjs-runtime.yml',
    mustIncludePaths: [
      '.github/workflows/nestjs-runtime.yml',
      'scripts/test-nestjs-runtime.mjs',
      'packages/api/infrastructure/bonds-default-nestjs/**',
      'packages/api/infrastructure/server-default-nestjs/**',
    ],
  },
  {
    file: 'fastify-runtime.yml',
    mustIncludePaths: [
      '.github/workflows/fastify-runtime.yml',
      'scripts/test-fastify-runtime.mjs',
      'packages/api/infrastructure/bonds-default-fastify/**',
      'packages/api/infrastructure/server-default-fastify/**',
    ],
  },
]

describe('runtime conformance workflow scoping and timeouts', () => {
  for (const { file, mustIncludePaths } of RUNTIME_WORKFLOWS) {
    const workflow = parse(
      readFileSync(new URL(`../../.github/workflows/${file}`, import.meta.url), 'utf8'),
    )

    it(`${file} path-scopes push and pull_request with a daily schedule backstop`, () => {
      expect(Array.isArray(workflow.on.push.paths)).toBe(true)
      expect(Array.isArray(workflow.on.pull_request.paths)).toBe(true)
      expect(workflow.on.push.paths).toEqual(workflow.on.pull_request.paths)
      for (const path of mustIncludePaths) {
        expect(workflow.on.push.paths).toContain(path)
      }
      expect(Array.isArray(workflow.on.schedule)).toBe(true)
      expect(workflow.on.schedule.length).toBeGreaterThan(0)
    })

    it(`${file} bounds its conformance job with timeout-minutes and isolates daily concurrency`, () => {
      expect(workflow.jobs.conformance['timeout-minutes']).toBeGreaterThan(0)
      expect(workflow.jobs.conformance['timeout-minutes']).toBeLessThanOrEqual(45)
      expect(workflow.concurrency.group).toContain("github.event_name == 'schedule'")
      expect(workflow.concurrency['cancel-in-progress']).toBe(true)
    })
  }
})
