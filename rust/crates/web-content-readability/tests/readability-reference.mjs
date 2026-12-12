import { text } from 'node:stream/consumers'
import { pathToFileURL } from 'node:url'

const { extractReadable } = await import(pathToFileURL(process.argv[2]).href)
const result = extractReadable(await text(process.stdin), {
  baseUrl: 'https://rust-fixture.example.test/article',
  includeLinks: true,
  format: 'text',
})
process.stdout.write(JSON.stringify({ description: result.description, links: result.links }))
