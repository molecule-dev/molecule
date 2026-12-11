import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [modules, baseUrl] = process.argv.slice(2)
const address = new URL(baseUrl)
assert.equal(address.protocol, 'http:')
assert.equal(address.hostname, '127.0.0.1')
assert.equal(address.pathname, '/v1')
const load = (name) => import(pathToFileURL(join(modules, '@molecule', name, 'dist', 'index.js')))
const { createProvider: localProvider } = await load('api-ai-local')
const {
  createProvider,
  DEFAULT_TELEOCR_MAX_OUTPUT_TOKENS,
  DEFAULT_TELEOCR_MODEL,
  OTSL_TOKENS,
  TELEOCR_LAYOUT_IMAGE_SIZE,
  TELEOCR_PROMPTS,
  TELEOCR_SYSTEM_PROMPT,
  TeleOcrTruncatedError,
  convertOtslToHtml,
  formatFormula,
} = await load('api-ocr-teleocr')

const ai = localProvider({ baseUrl })
const model = 'rust-teleocr-fixture'
const input = { data: Buffer.from('rust-png'), mimeType: 'image/png' }
const first = await createProvider({ ai, model }).recognize(input, { language: 'Estonian' })
const defaultResult = await createProvider({ ai }).recognize({
  data: Buffer.from('rust-default-png'),
  mimeType: 'image/png',
})
let truncation
await assert.rejects(
  createProvider({ ai, model, maxOutputTokens: 8 }).recognize(input),
  (error) => {
    assert.ok(error instanceof TeleOcrTruncatedError)
    const { message, partialText, maxOutputTokens } = error
    truncation = { message, partialText, maxOutputTokens }
    return true
  },
)
let modelErrorKey
const refused = createProvider({
  ai: {
    async *chat() {
      yield {
        type: 'error',
        message: 'rust-synthetic-private-model-detail',
        errorKey: 'ai.error.teleocrFixture',
      }
    },
  },
})
await assert.rejects(refused.recognize(input), (error) => {
  modelErrorKey = error.errorKey
  return true
})

const tableCases = [
  "<fcel>A & 'Rust'<lcel><fcel>B<nl><ucel><xcel><fcel>C",
  '<fcel>\ufeff Rust <ecel><nl><fcel>B',
  'rust-no-table',
  "<table><tr><th colspan='2'>Rust &amp; OCR</th></tr></table>",
]
const formulaCases = ['\\[ a+b \\]', '$a+b$', '\ufeffRust LaTeX', '\u0085rust\u0085']
process.stdout.write(
  JSON.stringify({
    transcription: { first, defaultResult, truncation },
    system: TELEOCR_SYSTEM_PROMPT,
    layoutImageSize: TELEOCR_LAYOUT_IMAGE_SIZE,
    defaultModel: DEFAULT_TELEOCR_MODEL,
    defaultMaxOutputTokens: DEFAULT_TELEOCR_MAX_OUTPUT_TOKENS,
    modelErrorKey,
    tokens: OTSL_TOKENS,
    prompts: Object.values(TELEOCR_PROMPTS),
    tables: tableCases.map(convertOtslToHtml),
    formulas: formulaCases.map(formatFormula),
  }),
)
