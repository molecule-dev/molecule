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
const languages = await provider.getSupportedLanguages('source')
const translation = await provider.translate({
  text: ['Use rust-token twice rust-token; {{1}}.', 'Hello 🌐'],
  targetLang: 'de',
  formality: 'prefer_more',
  glossaryId: 'rust-glossary',
  protect: ['rust', 'rust-token'],
})
const informal = await provider.translate({
  text: 'rust-informal',
  targetLang: 'de',
  sourceLang: 'en',
  formality: 'less',
  glossaryId: '',
})
let rejected = false
let invalid = false
try {
  await provider.translate({ text: 'rust-reject', targetLang: 'de' })
} catch (error) {
  rejected = error.$metadata?.httpStatusCode === 403
}
try {
  await provider.translate({ text: 'ä'.repeat(5001), targetLang: 'de' })
} catch {
  invalid = true
}
process.stdout.write(
  JSON.stringify({
    languages,
    translation,
    informal,
    usage: await provider.getUsage(),
    rejected,
    invalid,
  }),
)
