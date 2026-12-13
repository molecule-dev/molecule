import { text as readStdin } from 'node:stream/consumers'
import * as p from '@molecule/api-content'
import { createProvider, splitFrontMatter, SLUG_RE } from '@molecule/api-content-markdown'
import { join } from 'node:path'
const base = await readStdin(process.stdin)
const root = join(base, 'main')
const result = [p.hasProvider()]
try {
  p.getProvider()
} catch (e) {
  result.push(e.message)
}
const provider = createProvider()
p.setProvider(provider)
result.push(p.getProvider() === provider, p.hasProvider(), provider.name)

function captureError(e) {
  const err = {
    valid: p.isContentValidationError(e),
    message: e.message,
    path: e.path,
    code: e.code,
    reason: e.reason,
  }
  if (e.line !== undefined) err.line = e.line
  return err
}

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
  '---\ntitle: "   "\n---\nwhitespace title',
  '---\ntitle: null\n---\nnull title',
  '---\ntitle: Scalars\nn1: null\nn2: ~\nn3:\nn4: Null\nn5: NULL\nq1: "true"\nq2: \'123\'\nq3: "null"\nq4: \'0x10\'\nhex: 0x10\noct: 0o77\nneg: -42\nfl: 3.5\nsci: 1.5e2\nb1: True\nb2: FALSE\nlit: |\n  line1\n  line2\nfold: >\n  hello\n  world\ndate: "2026"\n---\nscalars body',
  '---\ntitle: YearMonth\ndate: "2026-05"\n---\nym body',
  '---\ntitle: YearInt\ndate: 2026\n---\nyear int body',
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
        error: captureError(e),
      })
    }
  }
}

// Invalid YAML syntax & line parity cases
const yamlErrors = []
for (const [exact, source] of [
  [true, '---\na: 1\na: 2\n---\nbody'],
  [false, '---\ntitle: [unclosed\n---\nbody'],
  [false, '---\na: 1\nb: [unclosed\n---\nbody'],
  [false, '---\na: 1\nb: "unterminated\n---\nbody'],
  [false, '---\na: 1\nb: {unclosed\n---\nbody'],
]) {
  const input = { source, path: 'Broken.md' }
  try {
    p.parseContent(input)
    yamlErrors.push({ exact, input, error: null })
  } catch (e) {
    yamlErrors.push({ exact, input, error: captureError(e) })
  }
}

// SlugRegex candidates
const slugCandidates = [
  'a',
  '0',
  'hello-world-2',
  'a--b',
  '',
  '-bad',
  'Bad',
  'a_b',
  'a b',
  '123',
  'a-',
  'z9-0',
]
const slugChecks = slugCandidates.map((value) => ({ value, matches: SLUG_RE.test(value) }))

const directories = [
  await p.readContentDirectory(root),
  await p.readContentDirectory(root, { includeDrafts: true }),
]
const customProvider = createProvider({
  recursive: false,
  extensions: ['.md'],
  slugFrom: 'filename',
  draftField: 'private',
  dateField: 'published',
})
p.setProvider(customProvider)
directories.push(await p.readContentDirectory(root))

// Custom draftField / dateField directory and parse validation errors
const customDir = join(base, 'custom')
const customDirectories = [
  await p.readContentDirectory(customDir),
  await p.readContentDirectory(customDir, { includeDrafts: true }),
]
const customParseErrors = []
for (const source of ['---\nprivate: nope\n---\nbody', '---\npublished: not-a-date\n---\nbody']) {
  const input = { source, path: 'Custom.md' }
  try {
    p.parseContent(input)
    customParseErrors.push({ input, error: null })
  } catch (e) {
    customParseErrors.push({ input, error: captureError(e) })
  }
}

// Reset to default provider for directory error cases
p.setProvider(provider)
const dirErrors = {}
for (const [label, target] of [
  ['duplicate', join(base, 'dup')],
  ['missing', join(base, 'does-not-exist')],
  ['notDir', join(root, 'First.md')],
]) {
  try {
    await p.readContentDirectory(target)
    dirErrors[label] = null
  } catch (e) {
    dirErrors[label] = captureError(e)
  }
}

console.log(
  JSON.stringify({
    result,
    cases,
    yamlErrors,
    slugChecks,
    directories,
    customDirectories,
    customParseErrors,
    dirErrors,
  }),
)
