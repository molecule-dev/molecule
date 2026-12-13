import { text as readStdin } from 'node:stream/consumers'
import { bond } from '@molecule/api-bond'
import { simpleProvider } from '@molecule/api-i18n'
import { en } from '@molecule/api-locales-user'
import { setStore } from '@molecule/api-database'
import { handlers, resource } from '@molecule/api-resource-user'
simpleProvider.addTranslations('en', en)
const { id, email, password, inputs } = JSON.parse(await readStdin(process.stdin))
let current = email
bond('password', { compare: async (supplied) => supplied === password })
setStore({
  findOne: async (table, conditions) => {
    const { field, value } = conditions[0]
    if (table === 'usersSecrets') return { passwordHash: 'reference' }
    if (field === 'id') return { email: current }
    if (value === 'taken' || value === 'taken@example.test') return { id: 'other' }
    return null
  },
  updateById: async (_table, _id, props) => {
    if ('email' in props) current = props.email
    return { affected: 1 }
  },
})
const results = []
for (const body of inputs) results.push(await handlers.update(resource)({ params: { id }, body }))
process.stdout.write(JSON.stringify(results))
