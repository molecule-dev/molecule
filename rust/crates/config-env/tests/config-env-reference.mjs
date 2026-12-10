import { pathToFileURL } from 'node:url'

const { createProvider } = await import(pathToFileURL(process.argv[2]).href)
const cases = JSON.parse(process.argv[3])
process.stdout.write(
  JSON.stringify(
    cases.map(([pattern, value]) => {
      try {
        return createProvider({ RUST_PATTERN: value }).validate([{ key: 'RUST_PATTERN', pattern }])
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error
        return { invalidPattern: true }
      }
    }),
  ),
)
