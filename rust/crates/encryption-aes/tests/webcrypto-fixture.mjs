import { createProvider } from '../../../../packages/api/bonds/encryption/webcrypto/src/provider.ts'

const input = JSON.parse((await Array.fromAsync(process.stdin.setEncoding('utf8'))).join(''))
const provider = createProvider({
  key: input.key,
  priorKeys: [{ version: 3, key: input.reserved }],
})
const opened = await provider.decrypt(input.ciphertext, input.context)
const ciphertext = await provider.encrypt(input.text, input.context)
const digest = await provider.hash(input.text)
const verify = await provider.verify(input.text, digest)
await provider.rotateKey(input.key, input.next)
const oldOpenedAfterRotation = await provider.decrypt(ciphertext, input.context)
const rotated = await provider.encrypt(input.text, input.context)
process.stdout.write(
  JSON.stringify({ opened, ciphertext, digest, verify, oldOpenedAfterRotation, rotated }),
)
