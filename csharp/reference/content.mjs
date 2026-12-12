import * as p from '@molecule/api-content'
import { createProvider, splitFrontMatter } from '@molecule/api-content-markdown'
import { readFileSync } from 'node:fs'
const root = readFileSync(0, 'utf8')
const result = [p.hasProvider()]
try {
  p.getProvider()
} catch (e) {
  result.push(e.message)
}
const provider = createProvider()
p.setProvider(provider)
result.push(p.getProvider() === provider, p.hasProvider(), provider.name)
const cases = []
for (const source of [
  'text',
  '\uFEFFHello\r\nworld',
  '---\n---\n\nbody',
  '---\r\ntitle: Test\r\ndraft: true\r\ndate: 2026-01-02\r\n---\r\n\r\npara',
  '---\nslug: post-2\ntags: [a, b]\nmeta:\n  rank: 2\n---\n# text',
  '---\nslug: 42\n---',
  '---\ndraft: yes\n---',
  '---\ndate: wrong\n---',
  '---\nslug: Bad\n---',
  '---\nmissing',
  '---\n- a\n---',
]) {
  for (const requiredFields of [[], ['title']]) {
    const input = { source, path: 'Entry.md' },
      options = { requiredFields }
    try {
      cases.push({
        input,
        options,
        split: splitFrontMatter(source, input.path),
        record: p.parseContent(input, options),
      })
    } catch (e) {
      cases.push({
        input,
        options,
        error: {
          valid: p.isContentValidationError(e),
          message: e.message,
          path: e.path,
          code: e.code,
          reason: e.reason,
          line: e.line,
        },
      })
    }
  }
}
const directories = [
  await p.readContentDirectory(root),
  await p.readContentDirectory(root, { includeDrafts: true }),
]
p.setProvider(
  createProvider({
    recursive: false,
    extensions: ['.md'],
    slugFrom: 'filename',
    draftField: 'private',
    dateField: 'published',
  }),
)
directories.push(await p.readContentDirectory(root))
console.log(JSON.stringify({ result, cases, directories }))
