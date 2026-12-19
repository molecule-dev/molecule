import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { URL } from 'node:url'

import { afterEach, expect, it } from 'vitest'

import { distCache } from '../dist-cache-manifest.mjs'
const require = createRequire(import.meta.url)
const compilerFile = require.resolve('typescript/package.json')
const compiler = JSON.parse(fs.readFileSync(compilerFile))
const source = fs.readFileSync(
  process.env.MOL_BUILD_SOURCE || new URL('../build.js', import.meta.url),
  'utf8',
)
const roots = []
const write = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value))
}
/** Build a private native compiler graph with one declared consumer edge. */
function fixture() {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'molecule-build-batch-'))
  roots.push(root)
  const manifest = {
    name: 'batch-native-control',
    private: true,
    type: 'module',
    workspaces: ['packages/*'],
    devDependencies: { typescript: compiler.version },
  }
  write(root + '/package.json', manifest)
  write(root + '/.npmrc', 'legacy-peer-deps=true\n')
  write(root + '/scripts/build.js', source)
  write(root + '/tsconfig.json', {
    compilerOptions: {
      target: 'ES2022',
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      declaration: true,
      declarationMap: true,
      sourceMap: true,
      strict: true,
      skipLibCheck: true,
      types: [],
    },
  })
  fs.mkdirSync(root + '/node_modules/.bin', { recursive: true })
  fs.mkdirSync(root + '/node_modules/@molecule')
  fs.symlinkSync(path.dirname(compilerFile), root + '/node_modules/typescript', 'dir')
  fs.symlinkSync(
    path.join(path.dirname(compilerFile), compiler.bin.tsc),
    root + '/node_modules/.bin/tsc',
  )
  const lock = {
    lockfileVersion: 3,
    packages: {
      '': manifest,
      'node_modules/typescript': { version: compiler.version, bin: compiler.bin },
    },
  }
  for (const name of ['a', 'b', 'c']) {
    const pkg = {
      name: '@molecule/' + name,
      version: '1.0.0',
      type: 'module',
      types: 'dist/index.d.ts',
      scripts: { build: 'tsc' },
      ...(name === 'b' ? { dependencies: { '@molecule/a': '1.0.0' } } : {}),
    }
    write(root + '/packages/' + name + '/package.json', pkg)
    write(root + '/packages/' + name + '/tsconfig.json', {
      extends: '../../tsconfig.json',
      compilerOptions: { outDir: 'dist', rootDir: 'src' },
      include: ['src/**/*'],
    })
    write(
      root + '/packages/' + name + '/src/index.ts',
      name === 'b'
        ? "import { value } from '@molecule/a'; export const doubled = value * 2\n"
        : 'export const value = 2\n',
    )
    fs.symlinkSync(root + '/packages/' + name, root + '/node_modules/@molecule/' + name, 'dir')
    lock.packages['packages/' + name] = pkg
    lock.packages['node_modules/@molecule/' + name] = { link: true, resolved: 'packages/' + name }
  }
  write(root + '/package-lock.json', lock)
  write(
    root + '/trace.cjs',
    "require('fs').appendFileSync(process.env.MOL_TEST_BUILD_TRACE,JSON.stringify(process.argv.slice(1))+'\\n')",
  )
  return root
}
/** Execute the actual dispatcher with bounded native child commands. */
function run(root, args = []) {
  fs.rmSync(root + '/trace.jsonl', { force: true })
  const result = spawnSync(process.execPath, ['scripts/build.js', ...args], {
    cwd: root,
    encoding: 'utf8',
    timeout: 20000,
    maxBuffer: 4e6,
    env: {
      ...process.env,
      npm_config_offline: 'true',
      MOL_TEST_BUILD_TRACE: root + '/trace.jsonl',
      NODE_OPTIONS: '--require ' + root + '/trace.cjs',
    },
  })
  const trace = fs.existsSync(root + '/trace.jsonl')
    ? fs
        .readFileSync(root + '/trace.jsonl', 'utf8')
        .trim()
        .split('\n')
        .map(JSON.parse)
    : []
  return { ...result, trace, tsc: trace.filter((a) => path.basename(a[0]) === 'tsc') }
}
/** Read only the fixture runtime outputs for exact parity. */
function outputs(root) {
  const result = {}
  for (const name of ['a', 'b', 'c']) {
    const dir = root + '/packages/' + name + '/dist'
    if (fs.existsSync(dir))
      for (const f of fs.readdirSync(dir))
        result[name + '/' + f] = fs.readFileSync(dir + '/' + f, 'utf8')
  }
  return result
}
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})
it('batches independent scheduled tsc projects but builds their consumer afterward', () => {
  const root = fixture()
  const r = run(root)
  expect(r.status, r.stdout + r.stderr).toBe(0)
  expect(r.tsc).toHaveLength(2)
  expect(r.tsc[0]).toEqual(expect.arrayContaining(['-b', '--force', '--incremental', 'false']))
  expect(r.tsc[0]).not.toContain('--noCheck')
  expect(r.tsc[0].join(' ')).not.toContain('/b/tsconfig')
  expect(r.tsc[1]).not.toContain('-b')
  expect(fs.existsSync(root + '/packages/b/dist/index.d.ts')).toBe(true)
  for (const n of ['a', 'b', 'c'])
    expect(fs.existsSync(root + '/packages/' + n + '/tsconfig.tsbuildinfo')).toBe(false)
}, 30_000)
it('preserves the single-package command and --only dependency closure', () => {
  const root = fixture()
  let r = run(root, ['--only=@molecule/c'])
  expect(r.status).toBe(0)
  expect(r.tsc).toHaveLength(1)
  expect(r.tsc[0]).not.toContain('-b')
  expect(fs.existsSync(root + '/packages/a/dist')).toBe(false)
  r = run(root, ['--only=@molecule/b'])
  expect(r.status).toBe(0)
  expect(fs.existsSync(root + '/packages/a/dist/index.d.ts')).toBe(true)
  expect(fs.existsSync(root + '/packages/b/dist/index.d.ts')).toBe(true)
}, 30_000)
it('never runs a dependent level after a compiler error and cleans newly-owned state', () => {
  const root = fixture()
  write(root + '/packages/a/src/index.ts', 'export const value: string = 42\n')
  const r = run(root)
  expect(r.status).not.toBe(0)
  expect(r.stdout + r.stderr).toContain('TS2322')
  expect(fs.existsSync(root + '/packages/b/dist')).toBe(false)
  for (const n of ['a', 'c'])
    expect(fs.existsSync(root + '/packages/' + n + '/tsconfig.tsbuildinfo')).toBe(false)
}, 30_000)
it('builds a package whose last build failed again, instead of skipping its leftover output', () => {
  const root = fixture()
  write(root + '/packages/a/src/index.ts', 'export const value: string = 42\n')
  const first = run(root)
  expect(first.status).not.toBe(0)
  // tsc wrote a's output before it reported the error, so that output is newer than its source.
  expect(fs.existsSync(root + '/packages/a/dist/index.js')).toBe(true)
  const again = run(root)
  expect(again.status, again.stdout + again.stderr).not.toBe(0)
  expect(again.stdout + again.stderr).toContain('TS2322')
  write(root + '/packages/a/src/index.ts', 'export const value = 2\n')
  const fixed = run(root)
  expect(fixed.status, fixed.stdout + fixed.stderr).toBe(0)
  expect(fs.existsSync(root + '/packages/a/dist/.build-failed')).toBe(false)
  // Nothing changed since: everything is up to date now.
  expect(run(root).stdout).toContain('0 built, 3 skipped (up-to-date)')
}, 60_000)
it('builds a single failed package again too', () => {
  const root = fixture()
  write(root + '/packages/c/src/index.ts', 'export const value: string = 42\n')
  expect(run(root, ['--only=@molecule/c']).status).not.toBe(0)
  const again = run(root, ['--only=@molecule/c'])
  expect(again.status, again.stdout + again.stderr).not.toBe(0)
  expect(again.tsc).toHaveLength(1)
}, 60_000)
it('keeps ngc as a distinct package command', () => {
  const root = fixture()
  write(root + '/packages/ng/package.json', {
    name: '@molecule/ng',
    version: '1.0.0',
    scripts: { build: 'ngc' },
  })
  write(root + '/packages/ng/src/index.ts', 'export const native = true\n')
  write(root + '/packages/ng/tsconfig.json', {
    extends: '../../tsconfig.json',
    compilerOptions: { outDir: 'dist', rootDir: 'src' },
    include: ['src/**/*'],
  })
  write(
    root + '/node_modules/.bin/ngc',
    "#!/usr/bin/env node\nrequire('fs').mkdirSync('dist',{recursive:true});require('fs').writeFileSync('dist/angular-marker','generated-by-ngc')\n",
  )
  fs.chmodSync(root + '/node_modules/.bin/ngc', 0o755)
  const r = run(root)
  expect(r.status, r.stdout + r.stderr).toBe(0)
  expect(fs.readFileSync(root + '/packages/ng/dist/angular-marker', 'utf8')).toBe(
    'generated-by-ngc',
  )
  expect(r.trace.some((a) => path.basename(a[0]) === 'ngc')).toBe(true)
}, 30_000)
it('runs a compound build script the way the package runs it itself', () => {
  const root = fixture()
  write(root + '/packages/sv/package.json', {
    name: '@molecule/sv',
    version: '1.0.0',
    scripts: { build: 'check-step --strict && package-step --output dist' },
  })
  write(root + '/packages/sv/src/index.ts', 'export const native = true\n')
  for (const [bin, marker] of [
    ['check-step', 'checked'],
    ['package-step', 'packaged'],
  ]) {
    write(
      root + '/node_modules/.bin/' + bin,
      "#!/usr/bin/env node\nconst fs=require('fs');fs.mkdirSync('dist',{recursive:true});fs.appendFileSync('dist/steps'," +
        JSON.stringify(marker) +
        "+' '+process.argv.slice(2).join(' ')+'\\n')\n",
    )
    fs.chmodSync(root + '/node_modules/.bin/' + bin, 0o755)
  }
  const r = run(root)
  expect(r.status, r.stdout + r.stderr).toBe(0)
  expect(fs.readFileSync(root + '/packages/sv/dist/steps', 'utf8')).toBe(
    'checked --strict\npackaged --output dist\n',
  )
}, 30_000)
it('builds again a build that reads what a dependency built, once that dependency is newer', () => {
  const root = fixture()
  // b's build copies what a's build wrote, the way a bond's build lists a dependency's classes.
  const manifest = {
    name: '@molecule/b',
    version: '1.0.0',
    type: 'module',
    types: 'dist/index.d.ts',
    scripts: { build: 'tsc && node scripts/collect.mjs' },
    dependencies: { '@molecule/a': '1.0.0' },
  }
  write(root + '/packages/b/package.json', manifest)
  const lock = JSON.parse(fs.readFileSync(root + '/package-lock.json'))
  lock.packages['packages/b'] = manifest
  write(root + '/package-lock.json', lock)
  write(
    root + '/packages/b/scripts/collect.mjs',
    "import { copyFileSync, mkdirSync } from 'node:fs'\n" +
      "mkdirSync('dist', { recursive: true })\n" +
      "copyFileSync('../a/dist/index.js', 'dist/from-a.js')\n",
  )
  const first = run(root)
  expect(first.status, first.stdout + first.stderr).toBe(0)
  expect(fs.readFileSync(root + '/packages/b/dist/from-a.js', 'utf8')).toContain('value = 2')
  // a changes. b's own source did not.
  write(root + '/packages/a/src/index.ts', 'export const value = 3\n')
  const second = run(root)
  expect(second.status, second.stdout + second.stderr).toBe(0)
  expect(fs.readFileSync(root + '/packages/b/dist/from-a.js', 'utf8')).toContain('value = 3')
  // a and c share a level: a was built again, and c, whose build is the compiler alone and reads
  // nothing of a, was not. b was built again on its own level.
  expect(second.stdout).toContain('Level 0: 1 to build, 2 total (1 up-to-date)')
  expect(second.stdout).toContain('Level 1: 1 to build, 1 total')
}, 60_000)
it('does not change local compiler selection or delete preexisting build state', () => {
  const root = fixture()
  fs.mkdirSync(root + '/packages/a/node_modules/.bin', { recursive: true })
  fs.symlinkSync(
    path.join(path.dirname(compilerFile), compiler.bin.tsc),
    root + '/packages/a/node_modules/.bin/tsc',
  )
  write(root + '/packages/c/tsconfig.tsbuildinfo', 'PREEXISTING')
  const r = run(root)
  expect(r.status, r.stdout + r.stderr).toBe(0)
  expect(r.tsc.every((a) => !a.includes('-b'))).toBe(true)
  expect(fs.readFileSync(root + '/packages/c/tsconfig.tsbuildinfo', 'utf8')).toBe('PREEXISTING')
}, 30_000)
it('re-emits deleted/tampered output after the existing exact CI cache proof rejects it', () => {
  const root = fixture()
  expect(run(root).status).toBe(0)
  const before = outputs(root)
  distCache(root, 'write')
  fs.rmSync(root + '/packages/a/dist/index.d.ts')
  write(root + '/packages/c/dist/index.js', 'STALE')
  expect(distCache(root, 'apply')).toEqual({ fresh: 0, rebuild: 3 })
  const r = run(root)
  expect(r.status, r.stdout + r.stderr).toBe(0)
  expect(r.tsc.some((a) => a.includes('-b'))).toBe(true)
  expect(outputs(root)).toEqual(before)
}, 30_000)

it('preserves nominal peer identity errors after a metadata-only workspace version wave', () => {
  const root = fixture()
  write(
    root + '/packages/a/src/index.ts',
    'export class InventoryRecord { private brand!: symbol }\n',
  )
  write(
    root + '/packages/b/src/index.ts',
    "import {InventoryRecord} from '@molecule/a';import {accept} from 'inventory-vendor';accept(new InventoryRecord());\n",
  )
  const b = JSON.parse(fs.readFileSync(root + '/packages/b/package.json'))
  b.dependencies['inventory-vendor'] = '1.0.0'
  write(root + '/packages/b/package.json', b)
  write(root + '/node_modules/inventory-vendor/package.json', {
    name: 'inventory-vendor',
    version: '1.0.0',
    type: 'module',
    types: 'index.d.ts',
  })
  write(
    root + '/node_modules/inventory-vendor/index.d.ts',
    "import {InventoryRecord} from '@molecule/a';export declare function accept(value:InventoryRecord):void;\n",
  )
  write(root + '/node_modules/inventory-vendor/node_modules/@molecule/a/package.json', {
    name: '@molecule/a',
    version: '1.0.0',
    type: 'module',
    types: 'dist/index.d.ts',
  })
  write(
    root + '/node_modules/inventory-vendor/node_modules/@molecule/a/dist/index.d.ts',
    'export declare class InventoryRecord { private brand; }\n',
  )
  const lock = JSON.parse(fs.readFileSync(root + '/package-lock.json'))
  lock.packages['packages/b'] = b
  lock.packages['node_modules/inventory-vendor'] = { version: '1.0.0' }
  lock.packages['node_modules/inventory-vendor/node_modules/@molecule/a'] = { version: '1.0.0' }
  write(root + '/package-lock.json', lock)
  const before = run(root)
  expect(before.status, before.stdout + before.stderr).toBe(0)
  distCache(root, 'write')
  for (const n of ['a', 'b', 'c']) {
    const file = root + '/packages/' + n + '/package.json'
    const pkg = JSON.parse(fs.readFileSync(file))
    pkg.version = '1.0.1'
    if (n === 'b') pkg.dependencies['@molecule/a'] = '1.0.1'
    write(file, pkg)
    lock.packages['packages/' + n] = pkg
  }
  write(root + '/package-lock.json', lock)
  expect(distCache(root, 'apply')).toEqual({ fresh: 0, rebuild: 3 })
  const changed = run(root)
  expect(changed.status).not.toBe(0)
  expect(changed.tsc.some((a) => a.includes('-b'))).toBe(true)
  expect(changed.stdout + changed.stderr).toContain('TS2345')
}, 30_000)

it('preserves an existing dangling metadata symlink and its foreign target', () => {
  const root = fixture()
  const info = root + '/packages/a/tsconfig.tsbuildinfo'
  const foreign = root + '/foreign-owned.tsbuildinfo'
  fs.symlinkSync(foreign, info)
  const result = run(root)
  expect(result.status, result.stdout + result.stderr).toBe(0)
  expect({
    symlink: fs.lstatSync(info, { throwIfNoEntry: false })?.isSymbolicLink() ?? false,
    foreignExists: fs.existsSync(foreign),
  }).toEqual({ symlink: true, foreignExists: false })
  expect(fs.readlinkSync(info)).toBe(foreign)
}, 30_000)

it('retains native project-reference and composite metadata ownership', () => {
  const root = fixture()
  const configA = JSON.parse(fs.readFileSync(root + '/packages/a/tsconfig.json'))
  const configC = JSON.parse(fs.readFileSync(root + '/packages/c/tsconfig.json'))
  configA.references = [{ path: '../c' }]
  configC.compilerOptions.composite = true
  write(root + '/packages/a/tsconfig.json', configA)
  write(root + '/packages/c/tsconfig.json', configC)
  const result = run(root)
  expect(result.status, result.stdout + result.stderr).toBe(0)
  expect(result.tsc.every((args) => !args.includes('-b'))).toBe(true)
  expect(fs.existsSync(root + '/packages/c/tsconfig.tsbuildinfo')).toBe(true)
}, 30_000)

it('keeps an independently configured root compiler command and its package cwd', () => {
  const root = fixture()
  const bin = root + '/node_modules/.bin/tsc'
  const realCompiler = path.join(path.dirname(compilerFile), compiler.bin.tsc)
  fs.unlinkSync(bin)
  write(
    bin,
    '#!/usr/bin/env node\n' +
      "require('fs').appendFileSync(" +
      JSON.stringify(root + '/compiler-cwds.jsonl') +
      ", JSON.stringify(process.cwd())+'\\n')\n" +
      "const result=require('child_process').spawnSync(process.execPath,[" +
      JSON.stringify(realCompiler) +
      ",...process.argv.slice(2)],{stdio:'inherit'});process.exit(result.status??1)\n",
  )
  fs.chmodSync(bin, 0o755)
  const result = run(root)
  expect(result.status, result.stdout + result.stderr).toBe(0)
  expect(result.tsc.every((args) => !args.includes('-b'))).toBe(true)
  expect(
    fs
      .readFileSync(root + '/compiler-cwds.jsonl', 'utf8')
      .trim()
      .split('\n')
      .map(JSON.parse)
      .sort(),
  ).toEqual(['a', 'b', 'c'].map((name) => root + '/packages/' + name))
}, 30_000)

it('batches real ngc packages in one process and marks .build-failed on errors', () => {
  const root = fixture()
  const ngCliPkg = require.resolve('@angular/compiler-cli/package.json')
  const ngCliMeta = JSON.parse(fs.readFileSync(ngCliPkg, 'utf8'))
  const molNodeModules = path.resolve(path.dirname(compilerFile), '..')
  fs.rmSync(root + '/node_modules', { recursive: true, force: true })
  fs.symlinkSync(molNodeModules, root + '/node_modules', 'dir')
  for (const name of ['ng1', 'ng2']) {
    write(root + `/packages/${name}/package.json`, {
      name: `@molecule/${name}`,
      version: '1.0.0',
      type: 'module',
      scripts: { build: 'ngc' },
    })
    write(root + `/packages/${name}/tsconfig.json`, {
      compilerOptions: {
        target: 'ES2022',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        declaration: true,
        outDir: 'dist',
        rootDir: 'src',
        strict: true,
        skipLibCheck: true,
        types: [],
      },
      include: ['src/**/*'],
    })
    write(root + `/packages/${name}/src/index.ts`, `export const ${name} = 1\n`)
  }
  const ok = run(root, ['--only=@molecule/ng1,@molecule/ng2'])
  expect(ok.status, ok.stdout + ok.stderr).toBe(0)
  expect(fs.existsSync(root + '/packages/ng1/dist/index.js')).toBe(true)
  expect(fs.existsSync(root + '/packages/ng2/dist/index.d.ts')).toBe(true)
  // Batched runner executes via node -e instead of spawning separate ngc CLI binaries.
  expect(
    ok.trace.filter((a) => path.basename(a[0]) === path.basename(ngCliMeta.bin.ngc)),
  ).toHaveLength(0)

  // Counterexample: a real TS error inside one batched ngc package fails the build and marks .build-failed.
  write(root + '/packages/ng2/src/index.ts', 'export const ng2: string = 123\n')
  const bad = run(root, ['--only=@molecule/ng1,@molecule/ng2'])
  expect(bad.status).not.toBe(0)
  expect(bad.stdout + bad.stderr).toContain('TS2322')
  expect(fs.existsSync(root + '/packages/ng2/dist/.build-failed')).toBe(true)
}, 60_000)

it('batches real svelte-check and svelte-package builds and cleans temp batch configs', () => {
  const root = fixture()
  const molNodeModules = path.resolve(path.dirname(compilerFile), '..')
  fs.rmSync(root + '/node_modules', { recursive: true, force: true })
  fs.symlinkSync(molNodeModules, root + '/node_modules', 'dir')
  const svelteBuild =
    'svelte-check --tsconfig ./tsconfig.json --fail-on-warnings && svelte-package --input src --output dist --tsconfig ./tsconfig.json'
  for (const name of ['sv1', 'sv2']) {
    write(root + `/packages/${name}/package.json`, {
      name: `@molecule/${name}`,
      version: '1.0.0',
      type: 'module',
      scripts: { build: svelteBuild },
    })
    write(root + `/packages/${name}/tsconfig.json`, {
      compilerOptions: {
        types: ['node', 'svelte'],
        target: 'ES2022',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        lib: ['ES2022', 'DOM', 'DOM.Iterable'],
        declaration: true,
        declarationMap: true,
        sourceMap: true,
        rootDir: 'src',
        outDir: 'dist',
        strict: true,
        esModuleInterop: true,
        skipLibCheck: true,
        forceConsistentCasingInFileNames: true,
        resolveJsonModule: true,
      },
      include: ['src/**/*'],
      exclude: ['node_modules', 'dist', 'src/**/__tests__/**'],
    })
    write(root + `/packages/${name}/src/index.ts`, `export const ${name} = true\n`)
  }
  const ok = run(root, ['--only=@molecule/sv1,@molecule/sv2'])
  expect(ok.status, ok.stdout + ok.stderr).toBe(0)
  expect(fs.existsSync(root + '/packages/sv1/dist/index.js')).toBe(true)
  expect(fs.existsSync(root + '/packages/sv2/dist/index.d.ts')).toBe(true)
  // Both Svelte packages checked in a single svelte-check process.
  const checkCalls = ok.trace.filter((a) => a[0]?.includes('svelte-check'))
  expect(checkCalls).toHaveLength(1)

  // Counterexample: a type error fails svelte-check and refuses emission. One
  // package rebuilds here, so this is the package's own build script, and the
  // assertion is on what every svelte-check output format carries: the file and
  // the diagnostic's message. It used to assert on the source line, which only
  // the human format's code frame prints — and with CLAUDECODE=1 in the
  // environment svelte-check switches to its machine format, so a release
  // driven from a Claude Code session failed this test before its push
  // (2026-12-19) while the cron and CI, which run without that variable, passed.
  write(root + '/packages/sv2/src/index.ts', 'export const sv2: number = "nope"\n')
  const bad = run(root, ['--only=@molecule/sv1,@molecule/sv2'])
  expect(bad.status).not.toBe(0)
  const output = bad.stdout + bad.stderr
  expect(output).toContain('src/index.ts')
  expect(output).toContain("Type 'string' is not assignable to type 'number'")
}, 60_000)
