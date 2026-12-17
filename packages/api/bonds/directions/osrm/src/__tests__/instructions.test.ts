/**
 * Tests for the English instructions written for OSRM steps.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { describeStep, ordinal, roadOf } from '../instructions.js'

const MIDDLE = { legIndex: 0, legCount: 1 }

/**
 * Describes a step built from a maneuver and road fields.
 * @param maneuver - The maneuver object.
 * @param road - Extra step fields (`name`, `ref`, `rotary_name`).
 * @param position - The step's leg and the route's leg count.
 * @returns The instruction.
 */
const say = (
  maneuver: Record<string, unknown>,
  road: Record<string, unknown> = {},
  position = MIDDLE,
): string => describeStep({ maneuver, ...road }, position)

describe('describeStep', () => {
  it('words departures with the compass heading', () => {
    expect(say({ type: 'depart', bearing_after: 178 }, { name: 'Friedrichstraße' })).toBe(
      'Head south on Friedrichstraße',
    )
    expect(say({ type: 'depart', bearing_after: 350 })).toBe('Head north')
    expect(say({ type: 'depart', bearing_after: -45 })).toBe('Head northwest')
    expect(say({ type: 'depart', bearing_after: 112 })).toBe('Head east')
    expect(say({ type: 'depart' }, { name: 'Main Street' })).toBe('Start on Main Street')
  })

  it('words arrivals at the destination and at waypoints', () => {
    expect(say({ type: 'arrive' }, {}, { legIndex: 1, legCount: 2 })).toBe(
      'Arrive at your destination',
    )
    expect(say({ type: 'arrive', modifier: 'right' }, {}, { legIndex: 0, legCount: 2 })).toBe(
      'Arrive at waypoint 1, on the right',
    )
    expect(say({ type: 'arrive', modifier: 'slight left' })).toBe(
      'Arrive at your destination, on the left',
    )
    expect(say({ type: 'arrive', modifier: 'straight' })).toBe(
      'Arrive at your destination, straight ahead',
    )
  })

  it.each([
    ['left', 'Turn left onto Main Street'],
    ['right', 'Turn right onto Main Street'],
    ['slight left', 'Bear left onto Main Street'],
    ['slight right', 'Bear right onto Main Street'],
    ['sharp left', 'Make a sharp left onto Main Street'],
    ['sharp right', 'Make a sharp right onto Main Street'],
    ['straight', 'Go straight onto Main Street'],
    ['uturn', 'Make a U-turn onto Main Street'],
  ])('words a %s turn', (modifier, expected) => {
    expect(say({ type: 'turn', modifier }, { name: 'Main Street' })).toBe(expected)
  })

  it('treats unknown types like turns and never reads inherited phrases', () => {
    expect(say({ type: 'teleport', modifier: 'left' })).toBe('Turn left')
    expect(say({ type: 'turn', modifier: 'constructor' }, { name: 'A' })).toBe('Continue onto A')
    expect(say({})).toBe('Continue')
  })

  it('words road changes and continuations', () => {
    expect(say({ type: 'new name', modifier: 'straight' }, { name: 'Unter den Linden' })).toBe(
      'Continue onto Unter den Linden',
    )
    expect(say({ type: 'new name' })).toBe('Continue')
    expect(say({ type: 'continue', modifier: 'straight' }, { name: 'B 96' })).toBe(
      'Continue on B 96',
    )
    expect(say({ type: 'continue', modifier: 'slight left' }, { name: 'B 96' })).toBe(
      'Continue left onto B 96',
    )
    expect(say({ type: 'continue', modifier: 'uturn' })).toBe('Make a U-turn')
    expect(say({ type: 'notification' })).toBe('Continue')
  })

  it('words merges, ramps, forks, lanes and road ends', () => {
    expect(say({ type: 'merge', modifier: 'slight right' }, { ref: 'A 100' })).toBe(
      'Merge right onto A 100',
    )
    expect(say({ type: 'on ramp', modifier: 'right' }, { ref: 'I 80' })).toBe(
      'Take the ramp on the right onto I 80',
    )
    expect(say({ type: 'ramp' })).toBe('Take the ramp')
    expect(say({ type: 'off ramp', modifier: 'slight right' }, { name: 'Exit 12' })).toBe(
      'Take the exit on the right onto Exit 12',
    )
    expect(say({ type: 'fork', modifier: 'slight left' }, { ref: 'I 80' })).toBe(
      'Keep left at the fork onto I 80',
    )
    expect(say({ type: 'fork', modifier: 'straight' })).toBe('Go straight at the fork')
    expect(say({ type: 'end of road', modifier: 'left' }, { name: 'Shore Road' })).toBe(
      'Turn left at the end of the road onto Shore Road',
    )
    expect(say({ type: 'end of road' })).toBe('Continue at the end of the road')
    expect(say({ type: 'use lane', modifier: 'right' })).toBe('Keep right')
    expect(say({ type: 'use lane', modifier: 'straight' })).toBe('Continue straight')
  })

  it('words roundabouts and rotaries with the exit to take', () => {
    expect(say({ type: 'roundabout', exit: 2 }, { name: 'Ring Road' })).toBe(
      'Enter the roundabout and take the 2nd exit onto Ring Road',
    )
    expect(say({ type: 'rotary', exit: 3 }, { rotary_name: 'Großer Stern' })).toBe(
      'Enter Großer Stern and take the 3rd exit',
    )
    expect(say({ type: 'rotary', exit: 0 })).toBe('Enter the roundabout')
    expect(say({ type: 'roundabout', exit: 1.5 })).toBe('Enter the roundabout')
    expect(say({ type: 'roundabout turn', modifier: 'left' })).toBe('At the roundabout, turn left')
    expect(say({ type: 'roundabout turn' })).toBe('At the roundabout, go straight')
    expect(say({ type: 'exit roundabout' }, { name: 'Ring Road' })).toBe(
      'Exit the roundabout onto Ring Road',
    )
    expect(say({ type: 'exit rotary' })).toBe('Exit the roundabout')
  })
})

describe('roadOf', () => {
  it('prefers the name, falls back to the ref, and ignores blanks', () => {
    expect(roadOf({ name: 'Main Street', ref: 'US 1' })).toBe('Main Street')
    expect(roadOf({ name: '  ', ref: ' US 1 ' })).toBe('US 1')
    expect(roadOf({ name: '' })).toBeUndefined()
    expect(roadOf({ name: 42 })).toBeUndefined()
  })
})

describe('ordinal', () => {
  it.each([
    [1, '1st'],
    [2, '2nd'],
    [3, '3rd'],
    [4, '4th'],
    [11, '11th'],
    [12, '12th'],
    [13, '13th'],
    [21, '21st'],
    [102, '102nd'],
    [111, '111th'],
  ])('writes %i as %s', (value, expected) => {
    expect(ordinal(value)).toBe(expected)
  })
})
