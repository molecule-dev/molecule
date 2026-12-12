import {
  adaptHandler,
  getUserId,
  queryString,
  queryLimit,
  queryOffset,
} from '@molecule/api-resource'

const handler = adaptHandler(async (req) => ({ statusCode: 201, body: { props: req.body } }), {
  mapRequest: (req) =>
    req.body && typeof req.body === 'object' && 'account' in req.body
      ? { body: req.body.account }
      : { response: { statusCode: 422, body: { errorKey: 'custom.missing' } } },
  mapResponse: (res) =>
    res.statusCode === 201
      ? { ...res, headers: { 'X-Adapted': '1' }, body: { wrapped: res.body } }
      : res,
})

const ok = await handler(
  { body: { account: { name: 'Ada' } }, params: {}, query: {}, headers: {} },
  { locals: {} },
)
const shortCircuit = await handler({ body: {}, params: {}, query: {}, headers: {} }, { locals: {} })

console.log(
  JSON.stringify({
    queryStringTrim: queryString('  hello  '),
    queryLimitClamped: queryLimit('500'),
    queryLimitMin: queryLimit('0'),
    queryOffsetClamped: queryOffset('-5'),
    queryOffsetValid: queryOffset('25'),
    userId: getUserId({ locals: { session: { userId: 'u-99' } } }),
    adaptedStatus: ok?.statusCode,
    shortCircuitStatus: shortCircuit?.statusCode,
  }),
)
