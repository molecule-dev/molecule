import * as content from '@molecule/api-content'
import * as md from '@molecule/api-content-markdown'
import { strict as assert } from 'node:assert'
const dir = process.argv[2]
const out = [content.hasProvider()]
try {
  content.getProvider()
} catch (e) {
  out.push(e.message)
}
const describe = (e) => [
  e.message,
  e.code,
  e.path,
  e.reason,
  e.line,
  content.isContentValidationError(e),
]
content.setProvider(md.provider)
out.push(content.hasProvider(), content.getProvider() === md.provider, md.provider.name)
for (const e of [
  null,
  {},
  { code: 'CONTENT_VALIDATION', path: 1 },
  { code: 'CONTENT_VALIDATION', path: '' },
])
  out.push(content.isContentValidationError(e))
const rows = []
for (const source of [
  'hello',
  '\uFEFF---\r\ntitle: Snow ☃\r\ndate: 2026-02-01\r\ntags: [one, two]\r\n---\r\n\r\nbody',
  '---\nslug: demo-2\ndraft: true\n---\n# Draft',
  '---\nslug: 5\n---',
  '---\nslug: ABC\n---',
  '---\ntitle: " "\n---',
  '---\ndate: 2026-01-03T08:13:00+02:00\n---',
  '---\ndate: invalid\n---',
  '---\ndraft: no\n---',
  '---\n- a\n---',
  '---\n---\n',
  '---\nmissing',
]) {
  for (const requireTitle of [true, false]) {
    const input = { source, path: 'Hello.md' }
    const options = { requiredFields: requireTitle ? ['title'] : [] }
    let split, expected
    try {
      split = md.splitFrontMatter(source, input.path)
      expected = content.parseContent(input, options)
    } catch (e) {
      assert.ok(content.isContentValidationError(e))
      expected = describe(e)
    }
    rows.push({ input, requireTitle, split, expected })
  }
}
for (const includeDrafts of [true, false])
  out.push(await content.readContentDirectory(dir, { includeDrafts }))
content.setProvider(
  md.createProvider({
    extensions: ['.MD'],
    recursive: false,
    slugFrom: 'filename',
    draftField: 'hide',
    dateField: 'published',
  }),
)
out.push(await content.readContentDirectory(dir))
content.setProvider(md.provider)
for (const path of [dir + '-invalid', dir + '/a.md', dir + '-missing'])
  try {
    await content.readContentDirectory(path)
  } catch (e) {
    out.push(describe(e))
  }
console.log(JSON.stringify({ rows, out }))
