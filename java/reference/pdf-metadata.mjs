import { createProvider } from '@molecule/api-pdf-molecule'
import { createInterface } from 'node:readline'
const provider = createProvider({ apiKey: '', servicesUrl: 'https://example.invalid' })
for await (const line of createInterface({ input: process.stdin })) {
  const data = Buffer.from(line, 'base64')
  console.log(JSON.stringify([await provider.getPageCount(data), await provider.getMetadata(data)]))
}
