import { describe, expectTypeOf, it } from 'vitest'

import type { NegativeSpacingScale, SpacingScale } from '../index.js'

/** A step's text with a minus in front of it: how a class writes the step pointing the other way. */
type Negated<Steps> = Steps extends number ? `-${Steps}` : never

describe('the negative steps of the spacing scale', () => {
  it('are every step of the scale other than zero, pointing the other way, and no other number', () => {
    expectTypeOf<`${NegativeSpacingScale}`>().toEqualTypeOf<Negated<Exclude<SpacingScale, 0>>>()
  })
})
