import express from 'express'
import * as address from '@molecule/api-resource-address'
import { replay } from './resource-server.mjs'
const router = express.Router()
for (const { method, path, handler } of address.routes) router[method](path, address[handler])
const sql = [
  'CREATE TEMP TABLE addresses(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),"userId" UUID NOT NULL,label TEXT,"recipientName" TEXT NOT NULL,line1 TEXT,line2 TEXT,city TEXT,region TEXT,"postalCode" TEXT,"countryIso" CHAR(2),phone TEXT,"isDefaultShipping" BOOLEAN DEFAULT FALSE,"isDefaultBilling" BOOLEAN DEFAULT FALSE,"createdAt" TIMESTAMPTZ DEFAULT now(),"updatedAt" TIMESTAMPTZ DEFAULT now())',
]
await replay(router, sql, async (call) => {
  const base = '/addresses'
  const sample = {
    recipientName: 'A Person',
    line1: '1 Example Lane',
    city: 'Test',
    postalCode: '00123',
    countryIso: 'gb',
    userId: 'ignored',
  }
  for (const { method, path } of address.routes)
    await call(method.toUpperCase(), path.replace(':id', 'none'), {}, 'anon')
  for (const body of [
    {},
    { label: '', recipientName: null, line1: 0, countryIso: 'G', isDefaultBilling: 1 },
    { ...sample, countryIso: 'ZZZ', phone: 'x'.repeat(65) },
    { ...sample, countryIso: '00' },
  ])
    await call('POST', base, body)
  const first = await call('POST', base, {
    ...sample,
    isDefaultShipping: true,
    isDefaultBilling: true,
  })
  const second = await call('POST', base, {
    ...sample,
    label: 'office',
    line2: 'unit 2',
    region: 'CA',
    phone: '1234',
    countryIso: 'us',
    isDefaultShipping: true,
  })
  await call('GET', base)
  await call('POST', base, { ...sample, isDefaultShipping: true }, 'other')
  await call('GET', base, {}, 'other')
  const one = base + '/' + first.id
  const two = base + '/' + second.id
  for (const method of ['GET', 'PATCH', 'DELETE'])
    await call(method, one, { city: 'Another' }, 'other')
  await call('POST', one + '/default', { kind: 'shipping' }, 'other')
  await call('GET', one)
  await call('POST', one + '/default', {})
  await call('POST', one + '/default', { kind: 'wrong' })
  await call('POST', one + '/default', { kind: 'shipping' })
  await call('GET', base)
  await call('POST', two + '/default', { kind: 'billing' })
  await call('GET', base)
  await call('PATCH', two, { label: null, countryIso: '', isDefaultBilling: 'true' })
  await call('PATCH', two, {
    isDefaultShipping: true,
    userId: 'ignored',
    city: 'Port',
    countryIso: 'ca',
  })
  await call('GET', base)
  await call('DELETE', two)
  await call('GET', base)
  await call('GET', two)
  await call('DELETE', two)
})
