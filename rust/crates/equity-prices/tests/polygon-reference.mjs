import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const [module, baseUrl] = process.argv.slice(2)
const { createProvider } = await import(pathToFileURL(module).href)
const provider = createProvider({ apiKey: 'rust-polygon-fixture', baseUrl })
const report = {
  quote: await provider.getQuote('RUST'),
  historical: await provider.getHistorical('RUST', '1m'),
  matches: await provider.searchSymbol('Rust fixture'),
  fundamentals: await provider.getFundamentals('RUST-NOQUOTE'),
  exchanges: await provider.listSupportedExchanges(),
  limits: [],
}
for (const symbol of ['RUST-LIMIT', 'RUST-LIMIT-DATE', 'RUST-LIMIT-RADIX']) {
  await assert.rejects(provider.getQuote(symbol), (error) => {
    assert.doesNotMatch(error.message, /rust-polygon-fixture/)
    report.limits.push([error.cause.code, error.cause.retryAfterSeconds])
    return true
  })
}
process.stdout.write(JSON.stringify(report))
