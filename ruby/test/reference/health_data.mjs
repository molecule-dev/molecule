const cases = { rxnorm: [], openFoodFacts: [] }

{
  const { createProvider } = await import('@molecule/api-drug-database-rxnorm')
  const config = { baseUrl: 'https://rxnav.example.test/REST/', timeout: 2500 }
  const provider = createProvider(config)

  async function run(op, args, replies) {
    const calls = []
    let idx = 0
    globalThis.fetch = async (url, opts) => {
      calls.push([url, opts.headers])
      const reply = replies[idx++] ?? { status: 200, body: {} }
      return Response.json(reply.body, { status: reply.status ?? 200 })
    }
    let outcome
    try {
      outcome = { result: await provider[op](...args) }
    } catch (error) {
      outcome = { error: error.message, status: error.status }
    }
    cases.rxnorm.push({ op, args, replies, calls, outcome })
  }

  await run('searchDrug', ['   '], [])
  await run(
    'searchDrug',
    ['metformin 500'],
    [
      {
        body: {
          drugGroup: {
            conceptGroup: [
              {
                tty: 'SCD',
                conceptProperties: [
                  { rxcui: '861007', name: 'metformin 500 MG Oral Tablet', tty: 'SCD' },
                ],
              },
              {
                tty: 'BN',
                conceptProperties: [{ rxcui: '151827', name: 'Glucophage', tty: 'BN' }],
              },
              {
                tty: 'DF',
                conceptProperties: [{ rxcui: '317541', name: 'Oral Tablet', tty: 'DF' }],
              },
            ],
          },
        },
      },
    ],
  )
  await run('searchDrug', ['aspirin'], [{ status: 500, body: {} }])
  await run('getDrug', ['missing'], [{ body: {} }])
  await run(
    'getDrug',
    ['861007'],
    [
      { body: { properties: { rxcui: '861007', name: 'metformin 500 MG', tty: 'SCD' } } },
      {
        body: {
          relatedGroup: {
            conceptGroup: [
              { tty: 'BN', conceptProperties: [{ rxcui: '151827', name: 'Glucophage' }] },
              { tty: 'DF', conceptProperties: [{ rxcui: '317541', name: 'Oral Tablet' }] },
              {
                tty: 'IN',
                conceptProperties: [
                  { rxcui: '6809', name: 'metformin' },
                  { rxcui: '', name: 'filler' },
                ],
              },
            ],
          },
        },
      },
    ],
  )
  await run(
    'getDrug',
    ['151827'],
    [
      { body: { properties: { rxcui: '151827', name: 'Glucophage', tty: 'BN' } } },
      { status: 503, body: {} },
    ],
  )
  await run('checkInteractions', [['6809']], [])
  await run(
    'checkInteractions',
    [['6809', '11289']],
    [
      {
        body: {
          fullInteractionTypeGroup: [
            {
              sourceName: 'DrugBank',
              fullInteractionType: [
                {
                  minConcept: [{ rxcui: '6809' }, { rxcui: '11289' }],
                  interactionPair: [
                    {
                      severity: 'Severe',
                      description: 'Monitor closely',
                      interactionConcept: [
                        { minConceptItem: { rxcui: '6809' } },
                        { minConceptItem: { rxcui: '11289' } },
                      ],
                    },
                    { severity: 'minor', description: 'Mild note' },
                    { severity: 'weird', description: 'Unclassified' },
                  ],
                },
              ],
            },
          ],
        },
      },
    ],
  )
  for (const status of [404, 410, 503, 500]) {
    await run('checkInteractions', [['6809', '11289']], [{ status, body: {} }])
  }
  await run(
    'getNDCs',
    ['861007'],
    [{ body: { ndcGroup: { ndcList: { ndc: ['00087-6060-05', '', '00087-6060-10'] } } } }],
  )
}

{
  const { createProvider } = await import('@molecule/api-nutrition-database-open-food-facts')
  const config = {
    baseUrl: 'https://off.example.test',
    userAgent: 'TestApp/2.0 (test@example.test)',
    timeout: 3200,
  }
  const provider = createProvider(config)

  async function run(op, args, reply) {
    const calls = []
    globalThis.fetch = async (url, opts) => {
      calls.push([url, opts.headers])
      return Response.json(reply.body ?? {}, {
        status: reply.status ?? 200,
        headers: reply.headers,
      })
    }
    let outcome
    try {
      outcome = { result: await provider[op](...args) }
    } catch (error) {
      outcome = {
        error: error.message,
        ...(error.code !== undefined ? { code: error.code } : {}),
        ...(error.status !== undefined ? { status: error.status } : {}),
        ...(error.retryAfterSeconds !== undefined
          ? { retryAfterSeconds: error.retryAfterSeconds }
          : {}),
      }
    }
    cases.openFoodFacts.push({ op, args, reply, calls, outcome })
  }

  const product = {
    code: '3017620422003',
    product_name: 'Hazelnut Spread',
    brands: 'BrandA, BrandB',
    image_front_url: 'https://img.example.test/front.jpg',
    ingredients_text: 'Sugar, palm oil, hazelnuts',
    serving_size: ' 15g ',
    serving_quantity: '15',
    product_quantity_unit: 'g',
    nutriments: {
      'energy-kcal_100g': 539,
      proteins_100g: 6.3,
      fat_100g: 30.9,
      'saturated-fat_100g': 10.6,
      carbohydrates_100g: 57.5,
      sugars_100g: 56.3,
      fiber_100g: 3.4,
      salt_100g: 0.107,
      'energy-kcal_serving': 81,
      sodium_serving: 0.006,
    },
  }
  const liquid = {
    _id: 'fallback-1',
    product_name: '   ',
    product_name_en: 'Oat Milk',
    quantity: '1 l',
    image_url: 'https://img.example.test/milk.jpg',
    ingredients_text_en: 'Water, oats',
    serving_quantity: 250,
    nutriments: { 'energy-kcal_100g': 45, sodium_100g: 0.04 },
  }

  await run('searchFood', ['hazelnut', { limit: 5, page: 2 }], {
    body: { products: [product, liquid] },
  })
  await run('searchFood', ['empty'], { body: {} })
  await run('getFoodByBarcode', ['3017620422003'], { body: { status: 1, product } })
  await run('getFood', ['0000000000000'], { body: { status: 0 } })
  await run('getFoodByBarcode', ['rate-limited'], {
    status: 429,
    headers: { 'retry-after': '12.8' },
  })
  await run('getFoodByBarcode', ['rate-limited-past'], {
    status: 429,
    headers: { 'retry-after': 'Wed, 21 Oct 2015 07:28:00 GMT' },
  })
  await run('getFoodByBarcode', ['rate-limited-none'], { status: 429 })
  await run('getFoodByBarcode', ['error-502'], { status: 502 })
}

console.log(JSON.stringify(cases))
