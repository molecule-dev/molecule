import { pathToFileURL } from 'node:url'

const { createProvider } = await import(pathToFileURL(process.argv[2]).href)
const provider = createProvider({
  region: 'us-east-1',
  endpoint: process.argv[3],
  credentials: {
    accessKeyId: 'rust-aws-key-fixture',
    secretAccessKey: 'rust-signing-secret',
    sessionToken: 'rust-session-fixture',
  },
})
const recognize = (data, mimeType) => provider.recognize({ data, mimeType }, { language: 'de' })
const pngBytes = Buffer.from(process.argv[4], 'base64')
const png = await recognize(pngBytes, 'image/png')
const empty = await recognize(Buffer.from('rust-empty'), 'image/jpg')
let rejected = false
let invalid = false
try {
  await recognize(Buffer.from('rust-error'), 'image/jpeg')
} catch (error) {
  rejected = error.$metadata?.httpStatusCode === 403
}
try {
  await recognize(pngBytes, 'image/tiff')
} catch {
  invalid = true
}
process.stdout.write(JSON.stringify({ png, empty, rejected, invalid }))
