import { pathToFileURL } from 'node:url'

const { createProvider } = await import(pathToFileURL(process.argv[2]).href)
const cases = JSON.parse(process.argv[3])
const mode = process.argv[4] ?? 'pattern'
if (mode === 'number') {
  const key = 'RUST_NUMBER'
  const results = cases.map((value) => {
    const number = Number(value)
    const bits = Number.isNaN(number)
      ? null
      : new BigUint64Array(new Float64Array([number]).buffer)[0].toString(16)
    const validation = createProvider({ [key]: value }).validate([
      { key, type: 'number', min: number, max: number },
    ])
    return { bits, validation }
  })
  process.stdout.write(JSON.stringify(results))
} else {
  process.stdout.write(
    JSON.stringify(
      cases.map(([pattern, value]) => {
        try {
          return createProvider({ RUST_PATTERN: value }).validate([
            { key: 'RUST_PATTERN', pattern },
          ])
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error
          return { invalidPattern: true }
        }
      }),
    ),
  )
}
