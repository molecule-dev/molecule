/** The workflow must deliver this commit's build to disjoint, fail-fast test runners. */
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { URL } from 'node:url'

import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

import { computeTestShards } from '../ci-test-shards.mjs'

const workflow = parse(
  readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8'),
)

describe('CI test sharding', () => {
  it('lets successful builds save their cache independently of test failures', () => {
    const { build, tests } = workflow.jobs
    expect(build.steps.some((step) => /npm test/.test(step.run ?? ''))).toBe(false)
    expect(tests.needs).toBe('build')
    expect(tests.strategy['fail-fast']).toBe("${{ github.event_name != 'schedule' }}")
    expect(tests.strategy.matrix.shard).toBe('${{ fromJson(needs.build.outputs.shards) }}')
    expect(tests.env.MOL_VITEST_SHARD).toBe(
      '${{ matrix.shard }}/${{ needs.build.outputs.shard_total }}',
    )
    expect(tests.env.MOL_VITEST_FAIL_FAST).toBe(
      "${{ github.event_name == 'schedule' && '0' || '1' }}",
    )
    expect(build.outputs.filter).toBe('${{ steps.test-scope.outputs.filter }}')
    expect(build.outputs.shards).toBe('${{ steps.test-shards.outputs.shards }}')
    expect(build.outputs.shard_total).toBe('${{ steps.test-shards.outputs.shard_total }}')
    expect(tests['timeout-minutes']).toBeGreaterThan(0)
    expect(workflow.jobs['rust-contract']['timeout-minutes']).toBeGreaterThan(0)
    expect(workflow.jobs['go-contract']['timeout-minutes']).toBeGreaterThan(0)
    expect(workflow.jobs['python-contract']['timeout-minutes']).toBeGreaterThan(0)
    const upload = build.steps.find(
      (step) =>
        step.uses?.startsWith('actions/upload-artifact') &&
        step.with.name.startsWith('molecule-dist'),
    )
    const download = tests.steps.find((step) => step.uses?.startsWith('actions/download-artifact'))
    expect(upload.with.name).toBe(download.with.name)
    expect(tests.steps.find((step) => /npm test/.test(step.run ?? '')).env.FILTER).toBe(
      '${{ needs.build.outputs.filter }}',
    )
  })

  it('round-trips compiled packages and their proof without transferring installed vendors', () => {
    const root = mkdtempSync(join(tmpdir(), 'ci-dist-archive-'))
    const write = (file, text) => {
      mkdirSync(dirname(join(root, file)), { recursive: true })
      writeFileSync(join(root, file), text)
    }
    try {
      write('packages/api/core/example/dist/index.js', 'export const value = 42\n')
      write('packages/api/core/example/node_modules/vendor/dist/index.js', 'must stay local')
      write('.dist-manifest.json', '{"proof":"same-run"}')
      // Built before the shard checks out: a restore that keeps this mtime makes the dist read
      // as older than the shard's fresh sources, so a test that checks freshness by mtime
      // (api-resource-user's assertDistIsCurrent) rejects the verified build.
      const built = new Date('2020-01-01T00:00:00Z')
      utimesSync(join(root, 'packages/api/core/example/dist/index.js'), built, built)
      const archive = workflow.jobs.build.steps.find(
        (step) => step.name === 'Archive compiled packages',
      )
      expect(archive).toBeDefined()
      execFileSync('bash', ['-e', '-o', 'pipefail', '-c', archive.run], {
        cwd: root,
        env: { ...process.env, RUNNER_TEMP: root },
      })
      const output = join(root, 'restored')
      // The shard's checkout writes the sources first, then the restore runs.
      const source = join(output, 'packages/api/core/example/src/index.ts')
      mkdirSync(dirname(source), { recursive: true })
      writeFileSync(source, 'export const value = 42\n')
      const restore = workflow.jobs.tests.steps.find(
        (step) => step.name === "Restore this commit's compiled packages",
      )
      execFileSync('bash', ['-e', '-c', restore.run], {
        cwd: output,
        env: { ...process.env, RUNNER_TEMP: root },
      })
      expect(
        readFileSync(join(output, 'packages/api/core/example/dist/index.js'), 'utf8'),
      ).toContain('42')
      expect(readFileSync(join(output, '.dist-manifest.json'), 'utf8')).toContain('same-run')
      expect(existsSync(join(output, 'packages/api/core/example/node_modules'))).toBe(false)
      expect(
        statSync(join(output, 'packages/api/core/example/dist/index.js')).mtimeMs,
        'restored dist is at least as new as the checked-out sources',
      ).toBeGreaterThanOrEqual(statSync(source).mtimeMs)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('scales shards with affected package count and fails closed to 12 shards when filter is empty', () => {
    const twelve = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]
    expect(computeTestShards('')).toEqual({ shardTotal: 12, shards: twelve })
    expect(computeTestShards(undefined)).toEqual({
      shardTotal: 12,
      shards: twelve,
    })
    expect(computeTestShards('packages/api/core/a packages/api/core/b')).toEqual({
      shardTotal: 1,
      shards: [1],
    })
    const twenty = Array.from({ length: 20 }, (_, i) => `packages/p${i}`).join(' ')
    expect(computeTestShards(twenty)).toEqual({ shardTotal: 2, shards: [1, 2] })
    const eighty = Array.from({ length: 80 }, (_, i) => `packages/p${i}`).join(' ')
    expect(computeTestShards(eighty)).toEqual({ shardTotal: 4, shards: [1, 2, 3, 4] })
    const twoHundred = Array.from({ length: 200 }, (_, i) => `packages/p${i}`).join(' ')
    expect(computeTestShards(twoHundred)).toEqual({
      shardTotal: 8,
      shards: [1, 2, 3, 4, 5, 6, 7, 8],
    })
    const fourHundred = Array.from({ length: 400 }, (_, i) => `packages/p${i}`).join(' ')
    expect(computeTestShards(fourHundred)).toEqual({ shardTotal: 12, shards: twelve })
  })
})
