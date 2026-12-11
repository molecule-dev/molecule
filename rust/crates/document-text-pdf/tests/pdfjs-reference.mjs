import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

const [module, plainPath, encryptedPath, boundedPath] = process.argv.slice(2)
const { createProvider, DOCUMENT_TEXT_LIMITS } = await import(pathToFileURL(module))
const [plain, encrypted, bounded] = await Promise.all(
  [plainPath, encryptedPath, boundedPath].map(async (path) => new Uint8Array(await readFile(path))),
)
const provider = createProvider()
const within = createProvider({ maxPages: 1, maxTextChars: 10 })
const input = (data, password) => ({ data: data.slice(), password })
const results = [
  await provider.extract(input(plain)),
  await provider.extract(input(plain), { maxPages: 1, includePages: false }),
  await within.extract(input(plain)),
  await provider.extract(input(encrypted, 'rust-fixture-reader')),
  await provider.extract(input(bounded)),
]

const failures = []
for (const call of [
  () => provider.extract(input(encrypted)),
  () => provider.extract(input(encrypted, 'rust-fixture-wrong')),
  () => provider.extract({ data: new TextEncoder().encode('Rust plain text') }),
  () => provider.extract(input(plain, '')),
  () =>
    provider.extract(input(plain, '🚀'.repeat(DOCUMENT_TEXT_LIMITS.maxPasswordChars / 2 + 1))),
]) {
  await assert.rejects(call, (error) => {
    if (error.name === 'PasswordException') failures.push('encrypted')
    else if (error.name === 'InvalidPDFException') failures.push('parse')
    else if (error.message.startsWith('"password"')) failures.push('invalid')
    else return false
    return true
  })
}

process.stdout.write(JSON.stringify({ limits: DOCUMENT_TEXT_LIMITS, results, failures }))
