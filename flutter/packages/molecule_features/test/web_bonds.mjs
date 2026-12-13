import { createServer } from 'node:http'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { extname, join, normalize } from 'node:path'
import assert from 'node:assert/strict'

const dir = process.argv[2]
const report = process.argv[3]

const expected = [
  [
    '@tanstack/table-core',
    '../../../packages/app/bonds/data-table/tanstack/package.json',
    'dependencies',
  ],
  ['photoswipe', '../../../packages/app/bonds/gallery/photoswipe/package.json', 'dependencies'],
  ['cropperjs', '../../../packages/app/bonds/image-crop/cropperjs/package.json', 'dependencies'],
  ['quill', '../../../packages/app/bonds/rich-text/quill/package.json', 'dependencies'],
  ['dompurify', '../../../packages/app/bonds/rich-text/quill/package.json', 'dependencies'],
  [
    'monaco-editor',
    '../../../packages/app/bonds/code-editor/monaco/package.json',
    'devDependencies',
  ],
]
for (const [pkg, manifestPath, field] of expected) {
  const want = JSON.parse(readFileSync(manifestPath, 'utf8'))[field][pkg]
  const got = JSON.parse(readFileSync(join(dir, pkg, 'package.json'), 'utf8')).version
  assert.equal(got, want, `version mismatch for ${pkg}: got ${got}, want ${want}`)
}

const staticFiles = new Map([
  [
    '/tanstack-table.js',
    ['application/javascript', join(dir, '@tanstack/table-core/build/umd/index.production.js')],
  ],
  [
    '/photoswipe.js',
    ['application/javascript', join(dir, 'photoswipe/dist/umd/photoswipe.umd.min.js')],
  ],
  ['/cropper.js', ['application/javascript', join(dir, 'cropperjs/dist/cropper.min.js')]],
  ['/cropper.css', ['text/css', join(dir, 'cropperjs/dist/cropper.min.css')]],
  ['/dompurify.js', ['application/javascript', join(dir, 'dompurify/dist/purify.min.js')]],
  ['/quill.js', ['application/javascript', join(dir, 'quill/dist/quill.js')]],
])
const monacoEsmRoot = join(dir, 'monaco-editor/esm')
const mimeTypes = {
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.ttf': 'font/ttf',
  '.json': 'application/json',
}

const server = createServer((req, res) => {
  const url = (req.url ?? '/').split('?')[0]
  if (staticFiles.has(url)) {
    const [mime, filePath] = staticFiles.get(url)
    res.writeHead(200, { 'Content-Type': mime, 'Access-Control-Allow-Origin': '*' })
    res.end(readFileSync(filePath))
    return
  }
  if (url.startsWith('/monaco-esm/')) {
    const rel = normalize(url.slice('/monaco-esm/'.length)).replace(/^(\.\.(\/|\\|$))+/, '')
    const full = join(monacoEsmRoot, rel)
    if (full.startsWith(monacoEsmRoot) && existsSync(full) && statSync(full).isFile()) {
      const ext = extname(full)
      if (ext === '.css') {
        const css = readFileSync(full, 'utf8')
        res.writeHead(200, {
          'Content-Type': 'application/javascript',
          'Access-Control-Allow-Origin': '*',
        })
        res.end(
          `const s = document.createElement('style'); s.textContent = ${JSON.stringify(css)}; document.head.appendChild(s);\n`,
        )
        return
      }
      const mime = mimeTypes[ext] ?? 'application/octet-stream'
      res.writeHead(200, { 'Content-Type': mime, 'Access-Control-Allow-Origin': '*' })
      res.end(readFileSync(full))
      return
    }
  }
  res.writeHead(404).end()
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
try {
  const child = spawn(
    'flutter',
    [
      'test',
      '--no-pub',
      '--platform',
      'chrome',
      '--dart-define=WEB_BONDS_ORIGIN=http://127.0.0.1:' + server.address().port,
      ...(report ? ['--file-reporter=json:' + report] : []),
      'test/tanstack_table_chrome.dart',
      'test/photoswipe_chrome.dart',
      'test/cropperjs_chrome.dart',
      'test/quill_chrome.dart',
      'test/monaco_chrome.dart',
    ],
    { stdio: 'inherit' },
  )
  const [status] = await once(child, 'close')
  assert.equal(status, 0)
} finally {
  server.closeAllConnections()
  server.close()
}
