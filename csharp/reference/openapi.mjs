import {
  addRouteToDoc,
  annotateOperation,
  createOpenApiHandler,
  defineOpenApi,
  normalizePath,
  routeToOperation,
  validateRequest,
} from '@molecule/api-openapi'

const doc = defineOpenApi({
  info: { title: 'Demo API', version: '1.2.3', description: 'Test API' },
  components: {
    schemas: {
      User: {
        type: 'object',
        properties: {
          email: { type: 'string', minLength: 3 },
          role: { type: 'string', enum: ['admin', 'member'] },
        },
        required: ['email'],
        additionalProperties: false,
      },
    },
  },
})

const route = {
  method: 'post',
  path: '/orgs/:orgId/users',
  summary: 'Create user',
  operationId: 'createUser',
  tags: ['users'],
  request: {
    params: {
      type: 'object',
      properties: { orgId: { type: 'string', minLength: 2 } },
      required: ['orgId'],
    },
    query: { type: 'object', properties: { dryRun: { type: 'boolean' } } },
    body: { $ref: '#/components/schemas/User' },
  },
  response: {
    201: { description: 'Created', body: { $ref: '#/components/schemas/User' } },
  },
}

const op = annotateOperation(route, routeToOperation(route), doc)
addRouteToDoc(doc, route, op)

const validRes = validateRequest(op, {
  params: { orgId: 'o1' },
  query: { dryRun: true },
  body: { email: 'a@b.co', role: 'admin' },
})

const invalidRes = validateRequest(op, {
  params: { orgId: 'x' },
  body: { role: 'invalid', extra: 1 },
})

const handler = createOpenApiHandler(doc, { pretty: false })
const runHandler = (method) => {
  const out = { status: null, headers: {}, body: null }
  handler(
    { method },
    {
      setHeader(k, v) {
        out.headers[k] = v
      },
      status(c) {
        out.status = c
        return this
      },
      send(b) {
        out.body = b
      },
    },
  )
  return out
}

process.stdout.write(
  JSON.stringify({
    normalized: normalizePath('/orgs/:orgId/users/:userId'),
    doc,
    validRes,
    invalidRes,
    getRes: runHandler('GET'),
    headRes: runHandler('HEAD'),
    postRes: runHandler('POST'),
  }),
)
