import { bond } from '@molecule/api-bond'
import { list } from '@molecule/api-resource-ai-models'

async function request(session) {
  let result = { status: 200 }
  const response = {
    locals: { session },
    status(code) {
      result.status = code
      return this
    },
    json(body) {
      result.body = body
    },
  }
  await list({}, response)
  return result
}
const denied = await request(undefined)
const session = { userId: 'example' }
const empty = await request(session)
bond('ai', 'openai', {})
const allowed = await request(session)
console.log(JSON.stringify({ denied, empty, allowed }))
