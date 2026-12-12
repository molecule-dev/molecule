import * as ai from '@molecule/api-ai'
import { bond, unbondAll } from '@molecule/api-bond'
const states = []
function capture() {
  let required
  try {
    required = ai.requireProvider().name
  } catch (e) {
    required = e.message
  }
  states.push([
    ai.getProvider()?.name ?? null,
    ai.hasProvider(),
    ai.getProviderByName('first')?.name ?? null,
    ai.hasProvider('second'),
    [...ai.getAllProviders().keys()],
    required,
  ])
}
capture()
bond('ai', 'first', { name: 'one' })
capture()
bond('ai', 'second', { name: 'two' })
capture()
unbondAll('ai')
ai.setProvider('first', { name: 'one' })
capture()
ai.setProvider('second', { name: 'two' })
capture()
ai.setProvider({ name: 'explicit' })
capture()
const estimates = [null, NaN, Infinity, -1, 0, 42].map((n) =>
  ai.estimateImageInputTokens(
    n === null
      ? null
      : {
          estimateImageInputTokens: (image) => ({
            known: image.model === 'test',
            upperBoundTokens: n,
          }),
        },
    { model: 'test', mediaType: 'image/png' },
  ),
)
console.log(JSON.stringify({ states, estimates }))
