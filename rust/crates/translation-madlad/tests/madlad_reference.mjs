import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const [endpoint, encodedTexts] = process.argv.slice(2)
const url = new URL(endpoint)
assert.equal(url.hostname, '127.0.0.1')
const {
  assemblePieces,
  createProvider,
  isTranslatable,
  MARKER_FORMS,
  markersIntact,
  maskWith,
  splitProtected,
  unmaskWith,
} = await import(pathToFileURL(process.env.MOLECULE_TEST_MADLAD_JS_MODULE))
const provider = createProvider({
  baseUrl: `${endpoint}///`,
  apiKey: 'rust-fixture',
  timeoutMs: 2_000,
  batchSize: 1,
  beamSize: 2,
  maxLength: 96,
})
assert.equal(provider.name, 'madlad')
const empty = await provider.translate({ text: [], targetLang: 'rust-absent' })
const [source, target] = await Promise.all([
  provider.getSupportedLanguages('source'),
  provider.getSupportedLanguages('target'),
])
const translation = await provider.translate({
  text: JSON.parse(encodedTexts),
  targetLang: '\uFEFFzh-TW\uFEFF',
  sourceLang: 'en-GB',
  protect: ['<<MARK', '<<MARK>>', '<<MARK>>'],
})
await assert.rejects(
  provider.translate({ text: 'Unsupported fixture', targetLang: 'rust-unsupported' }),
  { code: 'UNSUPPORTED_LANGUAGE', targetLang: 'rust-unsupported' },
)
await assert.rejects(provider.translate({ text: 'Reject route fixture', targetLang: 'zh-TW' }), {
  status: 400,
})
const usage = await provider.getUsage()
const pieces = splitProtected(' before <<MARK>> + (x) after <<MARK>> ', [
  '<<MARK',
  '<<MARK>>',
  '(x)',
])
const protection = MARKER_FORMS.map((form) => {
  const reordered = [2, 1, 0].map(form.write).join('|')
  const absent = [1, 1, 2].map(form.write).join('|')
  return {
    format: form.name,
    masked: maskWith(pieces.pieces, form),
    intact: markersIntact(reordered, pieces.originals.length, form),
    duplicate: markersIntact(absent, pieces.originals.length, form),
    reordered: unmaskWith(reordered, pieces.originals, form),
    unknown: unmaskWith(form.write(8), pieces.originals, form),
  }
})
const assembled = assemblePieces(pieces.pieces, ['avant', '+', 'après', ''], pieces.originals)
const kinds = [' ', '\u0345', 'ǅ', 'Ⅲ'].map(isTranslatable)
process.stdout.write(
  JSON.stringify({
    empty,
    source,
    target,
    translation,
    usage,
    protection,
    assembled,
    pieces,
    kinds,
  }),
)
