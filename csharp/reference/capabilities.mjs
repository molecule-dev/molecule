import * as pdf from '@molecule/api-pdf'
import * as geo from '@molecule/api-geolocation'
import * as enc from '@molecule/api-encryption'
pdf.setProvider({})
geo.setProvider({})
const messages = []
for (const call of [pdf.getMetadata, pdf.toImages, geo.autocomplete, geo.getTimezone]) {
  try {
    await call()
  } catch (error) {
    messages.push(error.message)
  }
}
const codes = [
  'bad-header',
  'unknown-key-version',
  'unknown-key',
  'auth',
  'truncated',
  'overflow',
  'internal',
  'unrecognized',
]
const errors = codes.map((code) => {
  const cause = new Error('cause')
  const e = new enc.EncryptionStreamError(code, 'sample', { cause })
  return [code, e.name, e.message, e.cause?.message, enc.isEncryptionStreamError(e)]
})
const stream = () => {}
console.log(
  JSON.stringify({
    messages,
    errors,
    format: enc.ENCRYPTED_STREAM_FORMAT,
    name: enc.ENCRYPTION_STREAM_ERROR_NAME,
    stream: [{}, { encryptStream: stream, decryptStream: stream }].map(enc.hasStreamEncryption),
  }),
)
