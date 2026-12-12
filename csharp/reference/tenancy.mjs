import { createProvider, runWithTenant } from '@molecule/api-multi-tenancy-schema'
const cases = []
const p = createProvider()
let outside, deleted
try {
  p.setTenant('outside')
} catch (e) {
  outside = e.message
}
try {
  await p.deleteTenant('absent')
} catch (e) {
  deleted = e.message
}
const trace = await Promise.all(
  Array.from({ length: 64 }, (_, i) =>
    runWithTenant('request' + i, async () => {
      const result = [p.getTenant()]
      await new Promise((resolve) => setImmediate(resolve))
      p.setTenant('changed' + i)
      result.push(
        await runWithTenant('nested', async () => {
          await Promise.resolve()
          return p.getTenant()
        }),
        p.getTenant(),
      )
      return result
    }),
  ),
)
for (const tenantHeader of ['x-tenant-id', 'X-Org'])
  for (const defaultTenantId of [undefined, 'fallback'])
    for (const mode of ['secure', 'allow', 'one', 'many', 'none', 'error']) {
      let id
      const resolveAuthorizedTenantIds = ['secure', 'allow'].includes(mode)
        ? undefined
        : async () => {
            if (mode === 'error') throw new Error('lookup failed')
            return mode === 'one' ? id : mode === 'many' ? [id, 'missing'] : null
          }
      const api = createProvider({
        tenantHeader,
        defaultTenantId,
        allowUnauthorizedTenantHeader: mode === 'allow',
        resolveAuthorizedTenantIds,
      })
      const tenant = await api.createTenant({ name: 'one', metadata: { tier: 2 } })
      id = tenant.id
      for (const value of [undefined, '', 'missing', id, [id, 'missing'], ['missing', id]]) {
        const req = { headers: { [tenantHeader.toLowerCase()]: value } }
        const result = { status: 200 }
        const res = {
          status(n) {
            result.status = n
            return this
          },
          json(body) {
            result.body = body
          },
        }
        await api.getTenantMiddleware()(req, res, (error) => {
          if (error) result.error = error.message
          else result.tenant = api.getTenant()
        })
        result.outside = api.getTenant()
        cases.push(
          JSON.parse(
            JSON.stringify({ tenantHeader, defaultTenantId, mode, value, result }).replaceAll(
              id,
              '@id',
            ),
          ),
        )
      }
    }
console.log(JSON.stringify({ cases, outside, deleted, trace }))
