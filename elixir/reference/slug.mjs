import { bond } from '@molecule/api-bond'
import { slugify, uniqueSlug, uniqueSlugInTable } from '@molecule/api-slug'
import assert from 'node:assert/strict'
bond('datastore', {
  async findOne(table, [{ field, operator, value }]) {
    assert.equal(table, 'items')
    assert.equal(field, 'slug')
    assert.equal(operator, '=')
    return { cafe: { id: '1' }, 'cafe-2': { id: '2' } }[value] ?? null
  },
})
const choices = []
for (const excludeId of [undefined, '1', '2', '3'])
  choices.push(await uniqueSlugInTable('items', 'slug', 'Café', { excludeId }))
const edges = [
  { separator: '' },
  { separator: '__', maxLength: 7 },
  { maxLength: 0 },
  { maxLength: -2 },
  { maxLength: 2.5 },
]
const values = edges.map((options) => slugify('One Two Three', options))
let attempts = 0,
  reason
try {
  await uniqueSlug(
    '!',
    () => {
      attempts++
      return true
    },
    { fallback: '', alwaysSuffix: true },
  )
} catch (e) {
  reason = e.message
}
console.log(JSON.stringify({ choices, edges, values, attempts, reason }))
