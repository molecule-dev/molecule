// Run from the repository root. Reuse the repository's exact versions and tarball
// integrity metadata without installing every workspace or running postinstall scripts.
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'

const [, , target, root = process.cwd()] = process.argv
if (!target) throw new Error('Provide an empty fixture directory')
const source = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')).packages
const dependencies = {}
const packages = { '': { dependencies } }
function collect(name, parent = '') {
  let key
  for (;;) {
    key = (parent ? parent + '/' : '') + 'node_modules/' + name
    if (source[key]) break
    if (!parent) throw new Error('Unresolved package ' + name)
    parent = parent.split('/node_modules/').slice(0, -1).join('/node_modules/')
  }
  if (packages[key]) return
  const pkg = source[key]
  if (!pkg.resolved?.startsWith('https://registry.npmjs.org/') || !/^sha512-/.test(pkg.integrity)) {
    throw new Error('Missing npm integrity for ' + key)
  }
  packages[key] = pkg
  for (const dep of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies }))
    collect(dep, key)
}
for (const name of [
  'dompurify',
  'monaco-editor',
  'marked',
  'marked-footnote',
  'react-markdown',
  'remark-gfm',
]) {
  collect(name)
  dependencies[name] = packages['node_modules/' + name].version
}
const cwd = resolve(target)
mkdirSync(cwd)
writeFileSync(
  join(cwd, 'package.json'),
  JSON.stringify({ private: true, dependencies, overrides: { dompurify: dependencies.dompurify } }),
)
writeFileSync(join(cwd, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages }))
execFileSync('npm', ['ci', '--ignore-scripts', '--no-fund', '--no-audit', '--legacy-peer-deps'], {
  cwd,
  stdio: 'inherit',
})

const mlcl = resolve(process.argv[4] ?? join(root, 'mlcl'))
const require = createRequire(join(mlcl, 'package.json'))
const esbuild = require('esbuild')
const dependenciesPath = join(cwd, 'node_modules')
const outdir = join(cwd, 'bundles')
const bonds = resolve(root, 'packages/app/bonds')
const options = {
  bundle: true,
  format: 'esm',
  platform: 'browser',
  minify: true,
  jsx: 'automatic',
  nodePaths: [dependenciesPath, join(mlcl, 'node_modules')],
  loader: { '.ttf': 'dataurl', '.svg': 'dataurl' },
  define: { 'process.env.NODE_ENV': '"production"' },
}
esbuild.buildSync({
  ...options,
  stdin: {
    resolveDir: bonds,
    loader: 'ts',
    contents: [
      "import {createProvider as monaco} from './code-editor/monaco/src/provider.ts'",
      "import {createQuillProvider as quill} from './rich-text/quill/src/provider.ts'",
      "import {createProvider as marked} from './markdown/marked/src/provider.ts'",
      "import {createProvider as react} from './markdown/react-markdown/src/provider.tsx'",
      "import 'quill/dist/quill.bubble.css'",
      "import 'quill/dist/quill.snow.css'",
      'window.moleculeContent = {monaco, quill, marked, react}',
    ].join('\n'),
  },
  outfile: join(outdir, 'content.js'),
})
// Preserve new URL('monaco-editor/…', import.meta.url) relative worker paths.
const workerDir = join(dependenciesPath, 'monaco-editor/esm/vs')
esbuild.buildSync({
  ...options,
  outbase: workerDir,
  outdir: join(outdir, 'monaco-editor'),
  entryPoints: [
    'editor/editor',
    'language/json/json',
    'language/html/html',
    'language/css/css',
  ].map((name) => join(workerDir, name + '.worker.js')),
})
