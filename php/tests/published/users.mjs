import { readFileSync } from 'node:fs'

import { simpleProvider } from '@molecule/api-i18n'
import { provider } from '@molecule/api-jwt-jsonwebtoken'
import { en } from '@molecule/api-locales-user'
import { handlers, resource } from '@molecule/api-resource-user'

simpleProvider.addTranslations('en', en)
const input = JSON.parse(readFileSync(0, 'utf8'))
if (input.token) {
  const { token, algorithm, key } = input
  const result = provider.verify(token, { algorithms: [algorithm] }, key)
  process.stdout.write(JSON.stringify(result))
} else {
  const create = handlers.create(resource)
  const results = []
  for (const body of input) results.push(await create({ body }, {}))
  process.stdout.write(JSON.stringify(results))
}
