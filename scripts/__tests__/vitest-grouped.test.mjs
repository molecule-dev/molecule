/** The grouped test runner on a real fixture repository: real Vitest, real project configs. */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { stripVTControlCharacters } from 'node:util'

import { afterEach, describe, expect, it } from 'vitest'

import { aggregateRoot } from '../lib/aggregate-root.mjs'
import * as grouped from '../vitest-grouped.mjs'
import { vitestBin } from '../vitest-with-tmp-root.mjs'

const {
  absoluteFilter,
  balancedGroups,
  BUDGET_REPORTER,
  isVitestlessPackage,
  projectConfigs,
  reporterArgs,
  rootProjectPatterns,
  runPool,
  selectProjects,
  shardProjects,
  splitVitestArgs,
  testTimeoutArgs,
  workersPerGroup,
} = grouped

const ROOT = path.resolve(import.meta.dirname, '../..')
const scratch = path.join(aggregateRoot(ROOT), '.experiments/vitest-grouped-tests')
const fixtures = []

/**
 * A repository with six packages (any red or slow when asked), the real runner and the real
 * root config. A package named in `timed` sets `testTimeout: 50` in its own config and its test
 * passes no limit of its own: `'sleep'` takes 200 ms, `'hang'` never settles; `'half'` sets
 * `testTimeout: 4000` instead and takes 2.6 s, which passes but uses more than half of its limit. With `nested`, a
 * seventh package's config declares two projects of its own (`one`, `two`), each with its own
 * `dir` and provided value, as the SvelteKit routing bond's three kit apps do.
 */
function fixture({ red = [], slow = [], timed = {}, nested = false, split = false } = {}) {
  fs.mkdirSync(scratch, { recursive: true })
  const dir = fs.mkdtempSync(path.join(scratch, 'repo-'))
  fixtures.push(dir)
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), text)
  }
  for (const file of [
    'scripts/vitest-grouped.mjs',
    'scripts/vitest-budget-reporter.mjs',
    'scripts/vitest-with-tmp-root.mjs',
    'scripts/lib/is-main.mjs',
    'scripts/vitest.config.ts',
    'vitest.config.ts',
  ])
    write(file, fs.readFileSync(path.join(ROOT, file), 'utf8'))
  write('package.json', JSON.stringify({ name: 'grouped-fixture', private: true, type: 'module' }))
  write(
    'scripts/__tests__/meta.test.ts',
    "import {it,expect} from 'vitest';it('meta guard',()=>expect(1).toBe(1))\n",
  )
  for (const name of ['a', 'b', 'c', 'd', 'e', 'testing']) {
    const pkg = name === 'testing' ? 'packages/api/testing' : `packages/api/core/${name}`
    const timing = timed[name]
    write(
      `${pkg}/vitest.config.ts`,
      `import {defineConfig} from 'vitest/config';export default defineConfig({test:{name:${JSON.stringify(name)},root:import.meta.dirname,include:['src/__tests__/*.test.ts'],environment:'node',maxWorkers:1${timing ? `,testTimeout:${timing === 'half' ? 4000 : 50}` : ''}}})\n`,
    )
    const wait =
      timing === 'hang'
        ? 'await new Promise(()=>{});'
        : timing === 'sleep'
          ? 'await new Promise((r)=>setTimeout(r,200));'
          : timing === 'half'
            ? 'await new Promise((r)=>setTimeout(r,2600));'
            : slow.includes(name)
              ? 'await new Promise((r)=>setTimeout(r,12000));'
              : ''
    write(
      `${pkg}/src/__tests__/sample.test.ts`,
      `import {it,expect} from 'vitest';it('package ${name} test',async()=>{${wait}expect(1).toBe(${red.includes(name) ? 2 : 1})}${timing ? '' : ',20000'})\n`,
    )
  }
  if (nested) {
    write(
      'packages/api/core/nested/vitest.config.ts',
      "import {defineConfig} from 'vitest/config';const project=(flavor)=>({root:import.meta.dirname,test:{name:'nested-'+flavor,dir:import.meta.dirname+'/src/__tests__/cases',include:['*.test.ts'],environment:'node',provide:{flavor}}});export default defineConfig({test:{projects:[project('one'),project('two')]}})\n",
    )
    write(
      'packages/api/core/nested/src/__tests__/cases/flavor.test.ts',
      "import {inject,it,expect} from 'vitest';it('nested flavor',()=>{const flavor=inject('flavor');expect(['one','two']).toContain(flavor);})\n",
    )
  }
  if (split) {
    // Shaped like the web kits' SSR split: the main project keeps Vitest's default include and
    // excludes one file by a path relative to the package, which a project of its own includes.
    write(
      'packages/api/core/split/vitest.config.ts',
      "import {defineConfig} from 'vitest/config';const only='src/__tests__/only.test.ts';export default defineConfig({test:{projects:[{test:{name:'split-main',exclude:['**/node_modules/**',only],provide:{flavor:'main'},environment:'node'}},{test:{name:'split-only',include:[only],provide:{flavor:'only'},environment:'node'}}]}})\n",
    )
    for (const flavor of ['main', 'only'])
      write(
        `packages/api/core/split/src/__tests__/${flavor}.test.ts`,
        `import {inject,it,expect} from 'vitest';it('split ${flavor}',()=>expect(inject('flavor')).toBe('${flavor}'))\n`,
      )
  }
  fs.mkdirSync(path.join(dir, 'tmp'))
  fs.symlinkSync(path.dirname(path.dirname(vitestBin(ROOT))), path.join(dir, 'node_modules'), 'dir')
  // Vitest colours its output in CI and turns colour off under an AI agent (std-env
  // `isAgent`), so the same run prints different bytes on each: match on the text only.
  const run = (args, groupSize = 2, concurrency = 2, extra = {}) => {
    const result = spawnSync(process.execPath, ['scripts/vitest-grouped.mjs', ...args], {
      cwd: dir,
      // The runner's own settings come only from `extra`: a release runs this suite under
      // MOL_VITEST_FAIL_FAST=1, which the fixture's runner would otherwise inherit and stop after
      // its first failing group (2026-11-17).
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([key]) => !key.startsWith('MOL_VITEST_')),
        ),
        TMPDIR: path.join(dir, 'tmp'),
        MOL_VITEST_GROUP_PROJECTS: String(groupSize),
        MOL_VITEST_GROUP_CONCURRENCY: String(concurrency),
        ...extra,
      },
      encoding: 'utf8',
      timeout: 60000,
    })
    return {
      ...result,
      stdout: stripVTControlCharacters(result.stdout),
      stderr: stripVTControlCharacters(result.stderr),
    }
  }
  return { dir, run }
}

/** Group start and exit events in the order the runner logged them. */
const events = (result) =>
  [...result.stderr.matchAll(/\[vitest-grouped\] group (\d+)\/\d+(:| exited)/g)].map((m) => ({
    group: Number(m[1]),
    exit: m[2] === ' exited',
  }))

/** The most groups that were running at once. */
const peakInFlight = (result) => {
  let running = 0
  let peak = 0
  for (const { exit } of events(result)) {
    running += exit ? -1 : 1
    peak = Math.max(peak, running)
  }
  return peak
}

afterEach(() => {
  for (const dir of fixtures.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('grouped Vitest runs', () => {
  it('runs every project once, in balanced groups of at most the group size', () => {
    const result = fixture().run([])
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.stderr).toContain('group 3/4: 2 projects')
    expect(result.stderr).toContain('group 4/4: 1 projects (scripts … scripts)')
    expect(result.stderr).not.toContain('group 5/')
    expect(result.stdout.match(/Test Files {2}\d+ passed/g)).toHaveLength(4)
  }, 60000)

  it('runs the later groups after a failure and exits with the failure', () => {
    const result = fixture({ red: ['a'] }).run([])
    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(/group 1\/4 exited 1/)
    expect(result.stderr).toMatch(/group 4\/4 exited 0/)
    expect(result.stdout + result.stderr).toContain('package a test')
  }, 60000)

  it('runs only the projects that path filters name, with their filters', () => {
    const result = fixture({ red: ['c'] }).run([
      'packages/api/core/a',
      'packages/api/core/b/',
      'scripts/__tests__',
    ])
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.stderr).toContain('group 2/2: 1 projects (scripts … scripts)')
    expect(result.stdout).toMatch(/Test Files {2}2 passed/)
    expect(result.stdout).toMatch(/Test Files {2}1 passed/)
  }, 60000)

  it('gives a flag to every group, its value read as Vitest reads it', () => {
    // A test-name filter runs only the named test; b's test would fail if it ran.
    const result = fixture({ red: ['b'] }).run(
      ['-t', 'package a', 'packages/api/core/a', 'packages/api/core/b'],
      1,
      1,
    )
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(events(result).filter((event) => !event.exit)).toHaveLength(2)
  }, 60000)

  it('runs a config that declares projects of its own as declared when a flag is given', () => {
    // 2026-11-26: any flag ran one Vitest process from the root config, where such a config is
    // one plain project and its SSR-only test ran in the browser project.
    const result = fixture({ split: true }).run(['--reporter=verbose', 'packages/api/core/split'])
    const out = result.stdout + result.stderr
    expect(result.status, out).toBe(0)
    expect(out).toMatch(/Test Files {2}2 passed \(2\)/)
  }, 60000)

  it('runs Vitest unchanged for a flag that needs one process, naming the plain-run configs', () => {
    const result = fixture({ split: true }).run([
      '--project',
      'a',
      'packages/api/core/a',
      'packages/api/core/split',
    ])
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.stderr).not.toContain('[vitest-grouped] group')
    expect(result.stderr).toContain('--project needs one Vitest process; running Vitest unchanged')
    expect(result.stderr).toContain('run as one plain project each: packages/api/core/split')
  }, 60000)

  it('skips package dirs that have no Vitest config without falling back to one ungrouped process', () => {
    // 2026-12-11: packages without a vitest.config.ts (e.g. Hono/WebCrypto runtime bonds) came in
    // through affected-projects / release pre-push filters, forced the single-process fallback,
    // broke every nested `test.projects` package, crashed sharded CI, and OOMed the 4 GB heap.
    const f = fixture({ split: true })
    const hono = path.join(f.dir, 'packages/api/core/hono')
    fs.mkdirSync(path.join(hono, 'src'), { recursive: true })
    fs.writeFileSync(
      path.join(hono, 'package.json'),
      JSON.stringify({ name: '@molecule/api-hono', version: '1.0.0' }),
    )
    fs.writeFileSync(path.join(hono, 'src/index.ts'), 'export const hono = true\n')

    const result = f.run(
      ['packages/api/core/hono', 'packages/api/core/split', 'scripts/__tests__'],
      2,
      1,
      { MOL_VITEST_SHARD: '1/1' },
    )
    const out = result.stdout + result.stderr
    expect(result.status, out).toBe(0)
    expect(result.stderr).not.toContain('running Vitest unchanged')
    expect(result.stderr).toContain(
      'skipped 1 package dir(s) with no Vitest config: packages/api/core/hono',
    )
    expect(out).toMatch(/Test Files {2}2 passed \(2\)/)

    // Counterexample: naming ONLY a vitest-less package still fails closed rather than greening an empty run.
    const alone = f.run(['packages/api/core/hono'], 2, 1)
    expect(alone.status).not.toBe(0)
    expect(alone.stderr).toContain('no Vitest projects selected')

    // Counterexample: a package that DOES have a vitest.config.ts outside the root globs is never skipped.
    const unwired = path.join(f.dir, 'packages/api/unwired/foo')
    fs.mkdirSync(unwired, { recursive: true })
    fs.writeFileSync(
      path.join(unwired, 'package.json'),
      JSON.stringify({ name: '@molecule/api-unwired-foo', version: '1.0.0' }),
    )
    fs.writeFileSync(path.join(unwired, 'vitest.config.ts'), 'export default {}\n')
    expect(isVitestlessPackage(f.dir, 'packages/api/core/hono')).toBe(true)
    expect(isVitestlessPackage(f.dir, 'packages/api/unwired/foo')).toBe(false)
    expect(isVitestlessPackage(f.dir, 'packages/api/core/missing')).toBe(false)
  }, 60000)

  it("gives way to the caller's own test timeout", () => {
    const result = fixture({ timed: { a: 'sleep' } }).run(
      ['--testTimeout=300000', 'packages/api/core/a'],
      1,
      1,
      { MOL_VITEST_TEST_TIMEOUT_MS: '100' },
    )
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.stderr).toContain('group 1/1 exited 0')
  }, 60000)

  it('runs two groups at once, so a slow group does not hold the later ones', () => {
    const result = fixture({ slow: ['a'] }).run([])
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(peakInFlight(result)).toBe(2)
    // The other lane moves on while group 1 waits on its slow test: group 3 starts before
    // group 1 ends. One group at a time, group 3 would start only after it.
    const order = events(result).map((e) => `${e.group}${e.exit ? ' exit' : ' start'}`)
    expect(order.indexOf('3 start')).toBeGreaterThan(-1)
    expect(order.indexOf('3 start')).toBeLessThan(order.indexOf('1 exit'))
    expect(result.stdout).toMatch(/Test Files {2}2 passed/)
  }, 60000)

  it('prints each held group whole: one header and one summary per block', () => {
    const result = fixture().run([])
    expect(result.status, result.stdout + result.stderr).toBe(0)
    const blocks = result.stdout.split(/^ RUN /m).slice(1)
    expect(blocks).toHaveLength(4)
    for (const block of blocks) expect(block.match(/Test Files /g)).toHaveLength(1)
  }, 60000)

  // No slow package: one group in flight at a time is what proves the order, and the 12 s wait
  // put four cold Vitest starts in a row past this test's 60 s limit on a loaded machine
  // (60.7 s in the 2026-11-24 release).
  it('runs the groups one after another when the concurrency is 1', () => {
    const result = fixture().run([], 2, 1)
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(peakInFlight(result)).toBe(1)
    expect(
      events(result)
        .filter((e) => e.exit)
        .map((e) => e.group),
    ).toEqual([1, 2, 3, 4])
  }, 60000)

  it('runs disjoint native shards and preserves the failing shard exit', () => {
    const f = fixture({ red: ['a'] })
    const first = f.run([], 60, 1, { MOL_VITEST_SHARD: '1/2' })
    const second = f.run([], 60, 1, { MOL_VITEST_SHARD: '2/2' })
    expect(first.status, first.stdout + first.stderr).toBe(1)
    expect(second.status, second.stdout + second.stderr).toBe(0)
    expect(first.stderr).toContain('shard 1/2: 4/7 projects')
    expect(second.stderr).toContain('shard 2/2: 3/7 projects')
    expect(first.stdout).toMatch(/1 failed \| 3 passed/)
    expect(second.stdout).toMatch(/Test Files {2}3 passed/)
    const empty = f.run([], 60, 1, { MOL_VITEST_SHARD: '8/8' })
    expect(empty.status).toBe(0)
    expect(empty.stderr).toContain('shard 8/8: 0/7 projects')
  }, 60000)

  it('stops scheduling native groups after failure when fail-fast is selected', () => {
    const result = fixture({ red: ['a'] }).run([], 1, 1, { MOL_VITEST_FAIL_FAST: '1' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('group 1/7 exited 1')
    expect(result.stderr).not.toContain('group 2/7:')
  }, 60000)

  it('runs explicitly prioritized projects first without widening the selected scope', () => {
    const result = fixture({ red: ['e'] }).run([], 1, 1, {
      MOL_VITEST_FAIL_FAST: '1',
      MOL_VITEST_PRIORITY: JSON.stringify(['packages/api/core/e']),
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(
      'group 1/7: 1 projects (packages/api/core/e … packages/api/core/e)',
    )
    expect(result.stderr).not.toContain('group 2/7:')
  }, 60000)

  it('refuses shard fallbacks that would duplicate the whole suite', () => {
    const result = fixture().run(['sample.test'], 2, 1, { MOL_VITEST_SHARD: '1/8' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('sharding requires project path filters')
  }, 60000)

  // 2026-11-17: a release's local pre-push run, at nice 10 on two shared cores, refused a wave on
  // scripts/__tests__/check-locale-placeholders.test.ts at the 5 s default (6.2 s taken). CI ran
  // it green. The variable lets that machine give tests longer while a wrong result or a hang
  // still fails.
  it('gives every project the MOL_VITEST_TEST_TIMEOUT_MS limit in place of its own', () => {
    const f = fixture({ timed: { a: 'sleep', b: 'sleep' } })
    const without = f.run(['packages/api/core/a', 'packages/api/core/b'], 1, 1)
    expect(without.status).toBe(1)
    expect(without.stdout + without.stderr).toContain('Test timed out in 50ms')
    const longer = f.run(['packages/api/core/a', 'packages/api/core/b'], 1, 1, {
      MOL_VITEST_TEST_TIMEOUT_MS: '300000',
    })
    expect(longer.status, longer.stdout + longer.stderr).toBe(0)
    expect(longer.stderr).toContain('group 2/2 exited 0')
  }, 60000)

  it('still fails a wrong result under MOL_VITEST_TEST_TIMEOUT_MS', () => {
    const result = fixture({ timed: { a: 'sleep' }, red: ['a'] }).run(
      ['packages/api/core/a'],
      2,
      1,
      {
        MOL_VITEST_TEST_TIMEOUT_MS: '300000',
      },
    )
    expect(result.status).toBe(1)
    expect(result.stdout + result.stderr).toMatch(/expected 1 to be 2/)
  }, 60000)

  it('still fails a test that never settles, at the MOL_VITEST_TEST_TIMEOUT_MS limit', () => {
    const result = fixture({ timed: { a: 'hang' } }).run(['packages/api/core/a'], 2, 1, {
      MOL_VITEST_TEST_TIMEOUT_MS: '500',
    })
    expect(result.status).toBe(1)
    expect(result.stdout + result.stderr).toContain('Test timed out in 500ms')
  }, 60000)

  it('passes MOL_VITEST_TEST_TIMEOUT_MS to an unchanged run too', () => {
    const result = fixture({ timed: { a: 'sleep' } }).run(
      ['--project', 'a', 'packages/api/core/a'],
      2,
      1,
      { MOL_VITEST_TEST_TIMEOUT_MS: '300000' },
    )
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.stderr).not.toContain('[vitest-grouped] group')
  }, 60000)

  // 2026-11-21: the locale placeholder sweep failed molecule CI at 6.1 s of its 5 s default (run
  // 44930204843) after green runs had taken 2.5 s and 3.2 s of it, and nothing read those times.
  it('names a test that used more than half of its time limit, and no other', () => {
    const result = fixture({ timed: { a: 'half' } }).run(
      ['packages/api/core/a', 'packages/api/core/b'],
      2,
      1,
    )
    expect(result.status, result.stdout + result.stderr).toBe(0)
    const lines = result.stdout.split('\n').filter((line) => line.startsWith('[vitest-budget]'))
    expect(lines, result.stdout).toHaveLength(1)
    expect(lines[0]).toMatch(
      /^\[vitest-budget\] \d+ of 4000 ms \(\d+%\): packages\/api\/core\/a\/src\/__tests__\/sample\.test\.ts > package a test$/,
    )
  }, 60000)

  it('prints no budget lines when the caller names its reporter', () => {
    const result = fixture({ timed: { a: 'half' } }).run(
      ['--reporter=verbose', 'packages/api/core/a'],
      2,
      1,
    )
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.stdout).toContain('package a test')
    expect(result.stdout).not.toContain('[vitest-budget]')
  }, 60000)

  it('runs a config that declares projects of its own as those projects, in a run of its own', () => {
    // 2026-11-19: listed in a group config, such a config ran as one plain project, so its
    // projects' plugins, provided values and `dir` never applied and the kit tests failed in CI.
    const { run } = fixture({ nested: true })
    const result = run(['packages/api/core/nested', 'packages/api/core/a'])
    const out = result.stdout + result.stderr
    // Run as one plain project, the package's one test file fails: nothing provides `flavor`.
    expect(result.status, out).toBe(0)
    // The plain package keeps its group; the declaring config is a group of its own, whose one
    // test file runs once in each of its two projects.
    expect(events(result).filter((event) => !event.exit)).toHaveLength(2)
    expect(out).toMatch(/Test Files {2}2 passed \(2\)/)
    expect(out).toMatch(/Test Files {2}1 passed \(1\)/)
  })

  it('runs a config that declares projects of its own from its own directory', () => {
    // 2026-11-26: run from the repository root, the kit configs' relative patterns matched
    // nothing, so solid-ui's SSR test ran in its browser project and failed in CI
    // ("window is not defined"); every such pattern is relative to the package, as Vitest
    // reads it when started there.
    const { run } = fixture({ split: true })
    const result = run(['packages/api/core/split'])
    const out = result.stdout + result.stderr
    expect(result.status, out).toBe(0)
    // Each file checks the project it ran in; run in the wrong one, it fails.
    expect(out).toMatch(/Test Files {2}2 passed \(2\)/)
  })

  it('runs Vitest unchanged when a filter names no project path', () => {
    const result = fixture({ red: ['b'] }).run(['sample.test'])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('names no project path')
    expect(result.stdout + result.stderr).toContain('package b test')
  }, 60000)
})

/**
 * The committed package Vitest configs. In a checkout, `git ls-files` names them. The release runs
 * this suite in a committed-tree export (`git archive` output inside the workspace repo), where
 * `git ls-files` answers for the workspace and lists none; the export holds exactly the committed
 * files, so there the files on disk are the list.
 *
 * @returns Repository-relative paths.
 */
function committedPackageConfigs() {
  const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: ROOT, encoding: 'utf8' })
  if (top.status === 0 && fs.realpathSync(top.stdout.trim()) === fs.realpathSync(ROOT)) {
    const listed = spawnSync('git', ['ls-files', '--', 'packages/**/vitest.config.ts'], {
      cwd: ROOT,
      encoding: 'utf8',
    })
    expect(listed.status).toBe(0)
    return listed.stdout.split('\n').filter(Boolean)
  }
  const found = []
  const walk = (dir) => {
    for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`
      if (entry.isDirectory() && entry.name !== 'node_modules') walk(rel)
      else if (entry.isFile() && entry.name === 'vitest.config.ts') found.push(rel)
    }
  }
  walk('packages')
  return found
}

describe('selection and grouping rules', () => {
  const dirs = ['packages/api/core/a', 'packages/api/core/ab', 'packages/app/x', 'scripts']

  it("makes every committed package's Vitest config a project of the root config", async () => {
    // A config no glob matches never runs in CI: @molecule/api-mock-server's tests sat outside
    // the run from April to 2026-11-22, and a new package family is the next one.
    const configs = committedPackageConfigs()
    expect(configs.length).toBeGreaterThan(100)
    const projects = new Set(projectConfigs(await rootProjectPatterns(ROOT), ROOT).values())
    expect(configs.filter((file) => !projects.has(file))).toEqual([])
  })

  it('partitions the selected projects exactly once, including empty valid shards', () => {
    const parts = Array.from({ length: 8 }, (_, i) => shardProjects(dirs, `${i + 1}/8`))
    expect(parts.flat().sort()).toEqual([...dirs].sort())
    expect(new Set(parts.flat()).size).toBe(dirs.length)
    expect(parts[7]).toEqual([])
    for (const bad of ['0/8', '9/8', '1/0', '1', '1/2x'])
      expect(() => shardProjects(dirs, bad)).toThrow(/shard/)
  })

  it('selects a project, the projects under a directory, or the project holding a path', () => {
    expect([...selectProjects(dirs, ['packages/api/core/a']).keys()]).toEqual([
      'packages/api/core/a',
    ])
    expect([...selectProjects(dirs, ['packages/api']).keys()]).toEqual([
      'packages/api/core/a',
      'packages/api/core/ab',
    ])
    expect([...selectProjects(dirs, ['scripts/__tests__/x.test.mjs']).entries()]).toEqual([
      ['scripts', ['scripts/__tests__/x.test.mjs']],
    ])
    expect(selectProjects(dirs, ['packages/api/core/abc'])).toBeNull()
  })

  it('gives each concurrent group an equal share of the default workers', () => {
    expect(workersPerGroup(4, 2)).toBe(2)
    expect(workersPerGroup(14, 2)).toBe(7)
    expect(workersPerGroup(2, 2)).toBe(1)
    expect(workersPerGroup(1, 4)).toBe(1)
  })

  it('reads MOL_VITEST_TEST_TIMEOUT_MS as a positive whole number of milliseconds', () => {
    expect(testTimeoutArgs(undefined)).toEqual([])
    expect(testTimeoutArgs('')).toEqual([])
    expect(testTimeoutArgs('300000')).toEqual(['--testTimeout=300000'])
    for (const bad of ['abc', '0', '-5', '1.5', '30s', ' 300'])
      expect(() => testTimeoutArgs(bad)).toThrow(/positive integer of milliseconds/)
  })

  it('keeps at most the limit in flight and starts nothing after a stop', async () => {
    let running = 0
    let peak = 0
    let release
    const gate = new Promise((resolve) => {
      release = resolve
    })
    const started = []
    const results = await runPool(
      6,
      2,
      async (index) => {
        started.push(index)
        running += 1
        peak = Math.max(peak, running)
        await (index === 0 ? gate : null)
        running -= 1
        return index === 2 ? 'stop' : index
      },
      (result) => {
        if (result !== 'stop') return false
        process.nextTick(release)
        return true
      },
    )
    // Task 0 is held until task 2 has stopped the pool, so tasks 1 and 2 run in the other
    // lane meanwhile, and the lane that ran task 0 starts nothing more.
    expect(peak).toBe(2)
    expect(started).toEqual([0, 1, 2])
    expect(results).toEqual([0, 1, 'stop'])
  })

  it('passes a path filter absolute, a directory with a slash so it names no sibling', () => {
    // Vitest reads a relative filter against each project's `dir`; an absolute one matches by prefix.
    expect(absoluteFilter(ROOT, 'scripts')).toBe(`${ROOT}/scripts/`)
    expect(absoluteFilter(ROOT, 'scripts/vitest-grouped.mjs')).toBe(
      `${ROOT}/scripts/vitest-grouped.mjs`,
    )
  })

  it('balances groups so sizes differ by at most one', () => {
    expect(balancedGroups([1, 2, 3, 4, 5], 2).map((g) => g.length)).toEqual([2, 2, 1])
    expect(balancedGroups([1, 2, 3, 4, 5, 6, 7], 3).map((g) => g.length)).toEqual([3, 2, 2])
    expect(balancedGroups([1, 2], 150)).toEqual([[1, 2]])
    expect(() => balancedGroups([1], 0)).toThrow(/positive integer/)
  })
})

describe('splitVitestArgs', () => {
  it('separates the filters from the flags and their values, as Vitest parses them', async () => {
    const split = await splitVitestArgs(
      ['-t', 'renders x', 'packages/a', '--reporter', 'verbose', 'packages/b'],
      ROOT,
    )
    expect(split.filters).toEqual(['packages/a', 'packages/b'])
    expect(split.flags).toEqual(['-t', 'renders x', '--reporter', 'verbose'])
    expect(split.options.testNamePattern).toBe('renders x')
  })

  it('takes a flag value that matches a filter for the value, not the filter', async () => {
    const split = await splitVitestArgs(['-t', 'packages/a', 'packages/a'], ROOT)
    expect(split.filters).toEqual(['packages/a'])
    expect(split.flags).toEqual(['-t', 'packages/a'])
  })
})

describe('reporterArgs', () => {
  it('keeps the reporters Vitest picks on its own, then adds the budget reporter', () => {
    expect(reporterArgs([], { agent: false, env: {} })).toEqual([
      '--reporter=default',
      `--reporter=${BUDGET_REPORTER}`,
    ])
    expect(
      reporterArgs(['packages/api'], { agent: true, env: { GITHUB_ACTIONS: 'true' } }),
    ).toEqual(['--reporter=agent', '--reporter=github-actions', `--reporter=${BUDGET_REPORTER}`])
  })

  it('adds nothing when the caller names a reporter, in either spelling', () => {
    expect(reporterArgs(['--reporter=verbose'], { agent: false, env: {} })).toEqual([])
    expect(reporterArgs(['--reporter', 'dot', 'x'], { agent: false, env: {} })).toEqual([])
  })
})
