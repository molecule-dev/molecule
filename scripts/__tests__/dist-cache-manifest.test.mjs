import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { URL } from 'node:url'

import { afterEach, describe, expect, it } from 'vitest'

import { checkBuildCommands, distCache } from '../dist-cache-manifest.mjs'

const require = createRequire(import.meta.url)
const compilerFile = require.resolve('typescript/package.json')
const compiler = JSON.parse(readFileSync(compilerFile, 'utf8'))
const roots = []

/**
 * A three-package build graph with the actual installed compiler and declared consumer edge.
 */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'mol-dist-proof-'))
  roots.push(root)
  const write = (file, value) => writeFileSync(join(root, file), value)
  mkdirSync(join(root, 'scripts'))
  mkdirSync(join(root, 'node_modules/.bin'), { recursive: true })
  symlinkSync(dirname(compilerFile), join(root, 'node_modules/typescript'), 'dir')
  symlinkSync(join(dirname(compilerFile), compiler.bin.tsc), join(root, 'node_modules/.bin/tsc'))
  // A second installed program, for build scripts that run two tools.
  mkdirSync(join(root, 'node_modules/fake-check'))
  writeFileSync(join(root, 'node_modules/fake-check/bin.js'), '// Checker\n')
  writeFileSync(
    join(root, 'node_modules/fake-check/package.json'),
    JSON.stringify({ name: 'fake-check', version: '1.0.0', bin: { 'fake-check': 'bin.js' } }),
  )
  symlinkSync(
    join(root, 'node_modules/fake-check/bin.js'),
    join(root, 'node_modules/.bin/fake-check'),
  )
  const manifest = { name: 'cache-regression', private: true, workspaces: ['packages/*'] }
  write('package.json', JSON.stringify(manifest))
  write('.npmrc', 'legacy-peer-deps=true\n')
  write('scripts/build.js', '// Build input\n')
  write('tsconfig.json', '{"compilerOptions":{"target":"ES2022"}}')
  const lock = {
    lockfileVersion: 3,
    packages: {
      '': manifest,
      'node_modules/typescript': { version: compiler.version, bin: compiler.bin },
      'node_modules/fake-check': { version: '1.0.0', bin: { 'fake-check': 'bin.js' } },
    },
  }
  for (const name of ['leaf', 'client', 'unrelated']) {
    const dir = `packages/${name}`
    mkdirSync(join(root, dir, 'src'), { recursive: true })
    mkdirSync(join(root, dir, 'dist'))
    const pkg = {
      name: `@molecule/${name}`,
      version: '1.0.0',
      scripts: { build: 'tsc' },
      ...(name === 'client' ? { dependencies: { '@molecule/leaf': '1.0.0' } } : {}),
    }
    write(`${dir}/package.json`, JSON.stringify(pkg))
    write(`${dir}/tsconfig.json`, '{"extends":"../../tsconfig.json","include":["src/**/*.ts"]}')
    write(`${dir}/src/index.ts`, 'export const value = 1\n')
    write(`${dir}/dist/index.js`, 'export const value = 1\n')
    write(`${dir}/dist/index.d.ts`, 'export declare const value = 1\n')
    lock.packages[dir] = pkg
  }
  write('package-lock.json', JSON.stringify(lock))
  expect(distCache(root, 'write')).toEqual({ written: 3 })
  return { root, write, lock }
}

/** Gives the leaf package a different build script, in its manifest and its lock record. */
function setLeafBuild({ write, lock }, build) {
  const pkg = { ...lock.packages['packages/leaf'], scripts: { build } }
  write('packages/leaf/package.json', JSON.stringify(pkg))
  lock.packages['packages/leaf'] = pkg
  write('package-lock.json', JSON.stringify(lock))
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('CI dist proof', () => {
  it('reuses unchanged outputs and rebuilds a changed package and its declared consumer', () => {
    const { root, write } = fixture()
    expect(distCache(root, 'apply')).toEqual({ fresh: 3, rebuild: 0 })
    write('packages/leaf/src/index.ts', 'export const value = 2\n')
    expect(distCache(root, 'apply')).toEqual({ fresh: 1, rebuild: 2 })
    expect(existsSync(join(root, 'packages/client/dist'))).toBe(false)
    expect(existsSync(join(root, 'packages/unrelated/dist'))).toBe(true)
  })

  it.each(['tsconfig.json', 'scripts/build.js', 'package-lock.json'])(
    'refuses restored output when global build input %s changes',
    (file) => {
      const { root, write, lock } = fixture()
      if (file === 'package-lock.json') {
        lock.packages['node_modules/typescript'].integrity = 'changed-resolution'
        write(file, JSON.stringify(lock))
      } else write(file, readFileSync(join(root, file), 'utf8') + '\n// changed\n')
      expect(distCache(root, 'apply')).toEqual({ fresh: 0, rebuild: 3 })
      expect(existsSync(join(root, 'packages/leaf/dist'))).toBe(false)
    },
  )

  it.each(['modified', 'missing', 'added'])('refuses %s output and its consumers', (kind) => {
    const { root, write } = fixture()
    if (kind === 'missing') rmSync(join(root, 'packages/leaf/dist/index.d.ts'))
    else write(`packages/leaf/dist/${kind === 'added' ? 'extra.js' : 'index.js'}`, 'changed\n')
    expect(distCache(root, 'apply')).toEqual({ fresh: 1, rebuild: 2 })
    expect(existsSync(join(root, 'packages/leaf/dist'))).toBe(false)
  })

  it('verifies every program a compound build script runs', () => {
    const fx = fixture()
    setLeafBuild(fx, 'fake-check --tsconfig ./tsconfig.json --fail-on-warnings && tsc')
    expect(distCache(fx.root, 'write')).toEqual({ written: 3 })
    expect(distCache(fx.root, 'apply')).toEqual({ fresh: 3, rebuild: 0 })
    fx.write('node_modules/fake-check/bin.js', '// Changed checker\n')
    expect(distCache(fx.root, 'apply')).toEqual({ fresh: 0, rebuild: 3 })
  })

  it("records a build that runs a script of the package's own with node, and rebuilds when the script changes", () => {
    const fx = fixture()
    mkdirSync(join(fx.root, 'packages/leaf/scripts'))
    fx.write('packages/leaf/scripts/post.mjs', '// Post-build step\n')
    setLeafBuild(fx, 'tsc && node scripts/post.mjs')
    expect(checkBuildCommands(fx.root)).toBe(3)
    expect(distCache(fx.root, 'write')).toEqual({ written: 3 })
    expect(distCache(fx.root, 'apply')).toEqual({ fresh: 3, rebuild: 0 })
    fx.write('packages/leaf/scripts/post.mjs', '// Changed post-build step\n')
    expect(distCache(fx.root, 'apply')).toEqual({ fresh: 1, rebuild: 2 })
    expect(existsSync(join(fx.root, 'packages/leaf/dist'))).toBe(false)
    expect(existsSync(join(fx.root, 'packages/client/dist'))).toBe(false)
  })

  it.each([
    'tsc $FLAGS',
    'tsc; rm -rf dist',
    'tsc | tee build.log',
    'tsc &&  fake-check',
    'tsc > build.log',
    'missing-tool && tsc',
    'tsc && node ../outside.mjs',
    'tsc && node scripts/missing.mjs',
    'tsc && node dist/post.js',
    'tsc && node -e x',
    'tsc && node --import=x scripts/post.mjs',
    'node',
  ])('refuses to record a build script whose programs are not certain (%s)', (build) => {
    const fx = fixture()
    mkdirSync(join(fx.root, 'packages/leaf/scripts'))
    fx.write('packages/leaf/scripts/post.mjs', '// Post-build step\n')
    fx.write('packages/leaf/dist/post.js', '// An output\n')
    fx.write('packages/outside.mjs', '// Outside the package\n')
    setLeafBuild(fx, build)
    const reason = `unverified build command: ${build} (packages/leaf)`
    expect(() => checkBuildCommands(fx.root)).toThrow(reason)
    expect(() => distCache(fx.root, 'write')).toThrow(reason)
    expect(distCache(fx.root, 'apply')).toEqual({ fresh: 0, rebuild: 3, reason })
  })

  it('checks the build scripts against the lockfile with nothing installed', () => {
    const fx = fixture()
    rmSync(join(fx.root, 'node_modules'), { recursive: true, force: true })
    expect(checkBuildCommands(fx.root)).toBe(3)
    setLeafBuild(fx, 'missing-tool && tsc')
    expect(() => checkBuildCommands(fx.root)).toThrow(
      'unverified build command: missing-tool && tsc (packages/leaf)',
    )
  })

  it('removes unverified restored output when the manifest is absent', () => {
    const { root } = fixture()
    rmSync(join(root, '.dist-manifest.json'))
    expect(distCache(root, 'apply')).toEqual({ fresh: 0, rebuild: 3 })
    expect(existsSync(join(root, 'packages/client/dist'))).toBe(false)
  })

  it.each([
    'packages/leaf/README.md',
    'packages/leaf/CHANGELOG.md',
    'scripts/__tests__/unrelated.test.mjs',
    'scripts/generate-readmes.mjs',
  ])('reuses unchanged compiler outputs after only %s changes', (file) => {
    const { root, write } = fixture()
    mkdirSync(dirname(join(root, file)), { recursive: true })
    write(file, '// New documentation or independent meta tooling\n')
    expect(distCache(root, 'apply')).toEqual({ fresh: 3, rebuild: 0 })
  })

  it('reuses unchanged ngc dist after package-root README/CHANGELOG edits while hashing src/README.md', () => {
    const fx = fixture()
    mkdirSync(join(fx.root, 'node_modules/ngc-pkg'))
    writeFileSync(join(fx.root, 'node_modules/ngc-pkg/bin.js'), '// ngc\n')
    writeFileSync(
      join(fx.root, 'node_modules/ngc-pkg/package.json'),
      JSON.stringify({ name: 'ngc-pkg', version: '1.0.0', bin: { ngc: 'bin.js' } }),
    )
    symlinkSync(
      join(fx.root, 'node_modules/ngc-pkg/bin.js'),
      join(fx.root, 'node_modules/.bin/ngc'),
    )
    fx.lock.packages['node_modules/ngc-pkg'] = { version: '1.0.0', bin: { ngc: 'bin.js' } }
    setLeafBuild(fx, 'ngc')
    expect(distCache(fx.root, 'write')).toEqual({ written: 3 })
    fx.write('packages/leaf/README.md', '# Updated Angular docs\n')
    fx.write('packages/leaf/CHANGELOG.md', '## 1.0.1\n')
    expect(distCache(fx.root, 'apply')).toEqual({ fresh: 3, rebuild: 0 })
    fx.write('packages/leaf/src/README.md', 'Source asset\n')
    expect(distCache(fx.root, 'apply')).toEqual({ fresh: 1, rebuild: 2 })
  })

  it.each(['src/README.md', 'template.html'])(
    'keeps source-tree documentation and arbitrary package assets (%s) in the proof',
    (file) => {
      const { root, write } = fixture()
      write(`packages/leaf/${file}`, 'Changed source asset\n')
      expect(distCache(root, 'apply')).toEqual({ fresh: 1, rebuild: 2 })
    },
  )

  it.each([
    "import './build-helper.mjs'\n",
    "const helper = './build-helper.mjs'; import(helper)\n",
    "import { createRequire } from 'node:module'; const load = createRequire(import.meta.url); load('./build-helper.mjs')\n",
  ])('refuses changed required builder helpers (%s)', (builder) => {
    const { root, write } = fixture()
    write('scripts/build.js', builder)
    write('scripts/build-helper.mjs', 'export const target = "ES2022"\n')
    expect(distCache(root, 'write')).toEqual({ written: 3 })
    write('scripts/build-helper.mjs', 'export const target = "ES2023"\n')
    expect(distCache(root, 'apply')).toEqual({ fresh: 0, rebuild: 3 })
  })

  it('retains helper-owned assets even when declarations shadow runtime JavaScript', () => {
    const { root, write } = fixture()
    write('scripts/build.js', "import './build-helper.js'\n")
    write(
      'scripts/build-helper.js',
      "import { readFileSync } from 'node:fs'; readFileSync(new URL('./build-data.json', import.meta.url))\n",
    )
    write('scripts/build-helper.d.ts', 'export {}\n')
    write('scripts/build-data.json', '{"target":"ES2022"}')
    expect(distCache(root, 'write')).toEqual({ written: 3 })
    write('scripts/build-data.json', '{"target":"ES2023"}')
    expect(distCache(root, 'apply')).toEqual({ fresh: 0, rebuild: 3 })
  })

  it('reuses the actual builder outputs when unrelated repository tooling changes', () => {
    const { root, write } = fixture()
    write('scripts/build.js', readFileSync(new URL('../build.js', import.meta.url), 'utf8'))
    expect(distCache(root, 'write')).toEqual({ written: 3 })
    write('packages/leaf/README.md', '# Updated booking API documentation\n')
    expect(distCache(root, 'apply')).toEqual({ fresh: 3, rebuild: 0 })
    // The static compiler import is covered by the verified build-tool inventory.
    write('scripts/doc-check.mjs', 'console.log("Unclassified script input")\n')
    expect(distCache(root, 'apply')).toEqual({ fresh: 3, rebuild: 0 })
  })

  it('keeps existing dist when another workspace and its npm link are added', () => {
    const { root, write, lock } = fixture()
    mkdirSync(join(root, 'packages/new/src'), { recursive: true })
    const pkg = { name: '@molecule/new', version: '1.0.0', scripts: { build: 'tsc' } }
    write('packages/new/package.json', JSON.stringify(pkg))
    write(
      'packages/new/tsconfig.json',
      '{"extends":"../../tsconfig.json","include":["src/**/*.ts"]}',
    )
    write('packages/new/src/index.ts', 'export const extra = true\n')
    lock.packages['packages/new'] = pkg
    lock.packages['node_modules/@molecule/new'] = { resolved: 'packages/new', link: true }
    write('package-lock.json', JSON.stringify(lock))
    expect(distCache(root, 'apply')).toEqual({ fresh: 3, rebuild: 1 })
  })

  it('ignores unrelated root commands but invalidates a changed build lifecycle', () => {
    const { root, write } = fixture()
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    write('package.json', JSON.stringify({ ...manifest, scripts: { lint: 'eslint .' } }))
    expect(distCache(root, 'apply')).toEqual({ fresh: 3, rebuild: 0 })
    write('package.json', JSON.stringify({ ...manifest, scripts: { prebuild: 'node setup.mjs' } }))
    expect(distCache(root, 'apply')).toEqual({ fresh: 0, rebuild: 3 })
  })

  it('ignores transient compiler caches (.svelte-kit, .angular, *.tsbuildinfo) so restored dist still hits', () => {
    const { root, write } = fixture()
    mkdirSync(join(root, 'packages/leaf/.svelte-kit/output'), { recursive: true })
    write('packages/leaf/.svelte-kit/output/cache.json', '{"generated":true}\n')
    mkdirSync(join(root, 'packages/leaf/src/__tests__/kit-app/.svelte-kit'), { recursive: true })
    write('packages/leaf/src/__tests__/kit-app/.svelte-kit/tsconfig.json', '{}\n')
    mkdirSync(join(root, 'packages/leaf/.angular/cache'), { recursive: true })
    write('packages/leaf/.angular/cache/tmp.json', '{}\n')
    write('packages/leaf/tsconfig.tsbuildinfo', '{"version":"5.9.0"}\n')
    expect(distCache(root, 'write')).toEqual({ written: 3 })

    // Simulate actions/cache restoring only packages/**/dist + .dist-manifest.json on a clean checkout.
    rmSync(join(root, 'packages/leaf/.svelte-kit'), { recursive: true, force: true })
    rmSync(join(root, 'packages/leaf/src/__tests__/kit-app/.svelte-kit'), {
      recursive: true,
      force: true,
    })
    rmSync(join(root, 'packages/leaf/.angular'), { recursive: true, force: true })
    rmSync(join(root, 'packages/leaf/tsconfig.tsbuildinfo'), { force: true })

    expect(distCache(root, 'apply')).toEqual({ fresh: 3, rebuild: 0 })
    expect(existsSync(join(root, 'packages/leaf/dist/index.js'))).toBe(true)
    expect(existsSync(join(root, 'packages/client/dist/index.js'))).toBe(true)
  })

  it('the actual builder skips docs-only edits and recompiles a source change and its consumer', () => {
    const { root, write } = fixture()
    write('scripts/build.js', readFileSync(new URL('../build.js', import.meta.url), 'utf8'))
    write(
      'tsconfig.json',
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          types: [],
          declaration: true,
          skipLibCheck: true,
        },
      }),
    )
    for (const name of ['leaf', 'client', 'unrelated']) {
      write(
        `packages/${name}/tsconfig.json`,
        JSON.stringify({
          extends: '../../tsconfig.json',
          compilerOptions: { rootDir: 'src', outDir: 'dist' },
          include: ['src/**/*.ts'],
        }),
      )
      rmSync(join(root, `packages/${name}/dist`), { recursive: true })
    }
    const build = () =>
      execFileSync(process.execPath, ['scripts/build.js'], {
        cwd: root,
        encoding: 'utf8',
        timeout: 30000,
        env: { ...process.env, npm_config_offline: 'true', npm_config_yes: 'false' },
      })
    expect(build()).toContain('Done. 3 built, 0 skipped')
    expect(distCache(root, 'write')).toEqual({ written: 3 })
    write('packages/leaf/README.md', '# Updated booking API documentation\n')
    expect(distCache(root, 'apply')).toEqual({ fresh: 3, rebuild: 0 })
    expect(build()).toContain('Done. 0 built, 3 skipped')
    write('packages/leaf/src/index.ts', 'export const value = 2\n')
    expect(distCache(root, 'apply')).toEqual({ fresh: 1, rebuild: 2 })
    expect(build()).toContain('Done. 2 built, 1 skipped')
    expect(readFileSync(join(root, 'packages/leaf/dist/index.js'), 'utf8')).toContain('value = 2')
  }, 30000)
})
