import { format } from 'prettier'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'

const output = new URL(
  '../core/src/main/resources/dev/molecule/language_names.json',
  import.meta.url,
)
const sidecar = await readFile(
  new URL('../../packages/api/bonds/ai-translation/madlad/sidecar/server.py', import.meta.url),
  'utf8',
)
const expectedDigest = sidecar.match(/"shared_vocabulary\.json": "([a-f0-9]{64})"/)?.[1]
assert.ok(expectedDigest, 'The MADLAD sidecar must pin its shared vocabulary.')

const existing = process.argv.includes('--check') ? await readFile(output, 'utf8') : undefined
let codes
if (existing) {
  const saved = JSON.parse(existing)
  assert.equal(saved.vocabularySha256, expectedDigest, 'The pinned MADLAD vocabulary changed.')
  codes = Object.keys(saved.languages)
} else {
  const vocabularyPath = process.argv[2]
  assert.ok(vocabularyPath, 'Pass the path to the pinned shared_vocabulary.json.')
  const vocabularyBytes = await readFile(vocabularyPath)
  const digest = createHash('sha256').update(vocabularyBytes).digest('hex')
  assert.equal(digest, expectedDigest, 'The MADLAD vocabulary checksum does not match.')
  const vocabulary = JSON.parse(vocabularyBytes)
  const tokens = Array.isArray(vocabulary) ? vocabulary : Object.keys(vocabulary)
  codes = tokens
    .filter((token) => token.startsWith('<2') && token.endsWith('>'))
    .map((token) => token.slice(2, -1))
}

assert.equal(new Set(codes).size, 493, 'The pinned MADLAD vocabulary has 493 unique tokens.')
const display = new Intl.DisplayNames(['en'], { type: 'language' })
const names = Object.fromEntries(
  [...new Set(codes)].sort().map((code) => {
    let label = code
    try {
      label = display.of(code.replaceAll('_', '-')) ?? code
    } catch (error) {
      if (!(error instanceof RangeError)) throw error
    }
    return [code, label]
  }),
)
const result = await format(
  JSON.stringify({ vocabularySha256: expectedDigest, languages: names }, null, 2) + '\n',
  { parser: 'json', printWidth: 100 },
)
if (existing) {
  assert.equal(existing, result, 'The Java MADLAD language labels have drifted.')
} else {
  await writeFile(output, result, 'utf8')
}
