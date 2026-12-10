import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const { module, key, token, choices } = JSON.parse(
  (await Array.fromAsync(process.stdin.setEncoding('utf8'))).join(''),
)
const { provider } = await import(pathToFileURL(module).href)
const results = choices.map((algorithms) => {
  try {
    const claims = provider.verify(token, algorithms === null ? {} : { algorithms }, key)
    assert.equal(claims.sub, 'rust-fixture-subject')
    return 'allowed'
  } catch (error) {
    if (error instanceof TypeError) return 'invalid-options'
    if (error.name === 'JsonWebTokenError' && error.message === 'invalid algorithm') {
      return 'restricted'
    }
    throw error
  }
})
process.stdout.write(JSON.stringify(results))
