import { createProvider as rxnorm } from '@molecule/api-drug-database-rxnorm'
import { createProvider as off } from '@molecule/api-nutrition-database-open-food-facts'
const baseUrl = 'https://fixture.invalid/v1'
const output = []
async function run(kind, method, args, replies, config = {}) {
  const calls = []
  globalThis.fetch = async (url, { headers }) => {
    calls.push({ url, headers })
    const [body, status = 200, after] = replies[calls.length - 1]
    return Response.json(body, { status, headers: after == null ? {} : { 'retry-after': after } })
  }
  const provider = (kind === 'rx' ? rxnorm : off)({ baseUrl, ...config })
  const row = { kind, method, args, replies, config, calls }
  try {
    row.value = await provider[method](...args)
  } catch (e) {
    row.error = {
      name: e.name,
      message: e.message,
      status: e.status,
      code: e.code,
      retryAfterSeconds: e.retryAfterSeconds,
    }
  }
  output.push(row)
}
const rx = (method, args, ...replies) => run('rx', method, args, replies)
const food = (method, args, ...replies) => run('food', method, args, replies)
const group = (tty, ...conceptProperties) => ({ tty, conceptProperties })
const conceptGroup = [
  group('BN', { tty: 'BN', name: 'B', rxcui: '101' }),
  group('IN', { tty: 'IN', name: 'A', rxcui: '12' }, { name: 'C' }, {}),
  group('DF', { name: 'Tablet' }, {}),
  {},
  group('MIN', { tty: 'MIN', name: 'D', rxcui: '14' }),
]
await rx('searchDrug', ['   '])
await rx('searchDrug', ['a *~ & b'], [{ drugGroup: { conceptGroup } }])
await rx('searchDrug', ['x'], [{}])
await rx('searchDrug', ['x'], [{}, 429])
await rx('getDrug', ['missing'], [{}])
for (const tty of ['BN', 'IN', 'SCDG', 'SBDC', 'other']) {
  await rx(
    'getDrug',
    ['a/b?'],
    [{ properties: { rxcui: '12', name: 'test', tty } }],
    [{ relatedGroup: { conceptGroup } }],
  )
}
await rx('getDrug', ['x'], [{ properties: { rxcui: '15' } }], [{}, 500])
await rx('getNDCs', ['a/b'], [{ ndcGroup: { ndcList: { ndc: ['', 1, '0', '42', null] } } }])
await rx('getNDCs', ['a'], [{}])
await rx('checkInteractions', [['a']])
for (const status of [404, 410, 503, 502]) await rx('checkInteractions', [['a', 'b']], [{}, status])
const interactionPair = [
  'minor',
  'low',
  'medium',
  'moderate',
  'HIGH',
  ' severe ',
  'contraindicated',
  'none',
  null,
].map((severity, i) => ({
  severity,
  description: i ? 'item' : undefined,
  interactionConcept: i ? [] : ['4', '5'].map((rxcui) => ({ minConceptItem: { rxcui } })),
}))
const fullInteractionType = [{ minConcept: [{ rxcui: '1' }, {}, { rxcui: '2' }], interactionPair }]
await rx(
  'checkInteractions',
  [['a', 'b', 'c']],
  [
    {
      fullInteractionTypeGroup: [
        { sourceName: 'fixture', fullInteractionType },
        { fullInteractionType },
      ],
    },
  ],
)
const products = [
  {
    _id: 'x',
    brands: ' , hi',
    product_name: '  ',
    product_name_en: 'A',
    image_front_url: '',
    image_url: 'image',
    ingredients_text_en: 'salt',
  },
  {
    code: '123',
    brands: ' A, B',
    quantity: '1 L',
    product_name: 'B',
    image_front_url: 'front',
    ingredients_text: 'milk',
    serving_quantity: '250',
    serving_size: ' glass ',
    nutriments: {
      'energy-kcal_100g': 2,
      proteins_100g: '1',
      fat_100g: 0,
      'saturated-fat_100g': 1,
      carbohydrates_100g: '8',
      sugars_100g: 1,
      fiber_100g: 1,
      salt_100g: '0.3',
      sodium_serving: 0.03,
      salt_serving: 5,
    },
  },
  {
    code: '',
    product_quantity_unit: 'ML',
    serving_quantity: 3,
    nutriments: { fat_100g: 'invalid', sodium_100g: 0, salt_100g: 2 },
  },
  { serving_quantity: 2, nutriments: { fat_serving: 0 } },
  {},
]
await food('searchFood', ['café & milk'], [{ products }])
await run('food', 'searchFood', ['a', { limit: 8, page: 3 }], [[{}]], { userAgent: 'test/1.0' })
for (const method of ['getFood', 'getFoodByBarcode']) {
  await food(method, ['a/b'], [{ status: 1, product: products[1] }])
  await food(method, ['123'], [{ status: 0, product: products[0] }])
  await food(method, ['123'], [{}, 404])
}
for (const after of [null, '', '2.8', 'invalid', 'Wed, 21 Oct 2015 07:28:00 GMT'])
  await food('getFood', ['abc'], [{}, 429, after])
console.log(JSON.stringify(output))
