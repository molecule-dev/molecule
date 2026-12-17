/**
 * English turn-by-turn instructions for OSRM steps. OSRM describes each
 * maneuver as data (`type`, `modifier`, `exit`, `bearing_after`) and the
 * road `name` / `ref`, but sends no text, so the bond writes the sentence.
 *
 * @see https://project-osrm.org/docs/v5.24.0/api/#stepmaneuver-object
 *
 * @module
 */

/** Where a step sits in its route, for arrival wording. */
export interface StepPosition {
  /** Index of the step's leg in the route. */
  legIndex: number
  /** How many legs the route has. */
  legCount: number
}

/** The compass words for each 45° sector, starting at north. */
const COMPASS = [
  'north',
  'northeast',
  'east',
  'southeast',
  'south',
  'southwest',
  'west',
  'northwest',
] as const

/**
 * Turns a bearing into a compass word.
 * @param bearing - Degrees clockwise from north.
 * @returns The compass word, or `undefined` when the bearing is not a finite number.
 */
const compassOf = (bearing: unknown): string | undefined => {
  if (typeof bearing !== 'number' || !Number.isFinite(bearing)) return undefined
  const normalized = ((bearing % 360) + 360) % 360
  return COMPASS[Math.round(normalized / 45) % COMPASS.length]
}

/**
 * Writes a positive integer as an English ordinal.
 * @param value - The number.
 * @returns `'1st'`, `'2nd'`, `'3rd'`, `'4th'`, `'11th'`, `'21st'`, ….
 */
export const ordinal = (value: number): string => {
  const lastTwo = value % 100
  if (lastTwo >= 11 && lastTwo <= 13) return `${value}th`
  switch (value % 10) {
    case 1:
      return `${value}st`
    case 2:
      return `${value}nd`
    case 3:
      return `${value}rd`
    default:
      return `${value}th`
  }
}

/**
 * The side a modifier points to.
 * @param modifier - OSRM's maneuver modifier.
 * @returns `'left'`, `'right'`, or `undefined` for straight, U-turn or none.
 */
const sideOf = (modifier: string | undefined): 'left' | 'right' | undefined => {
  if (modifier === undefined || modifier === 'uturn') return undefined
  if (modifier.endsWith('left')) return 'left'
  if (modifier.endsWith('right')) return 'right'
  return undefined
}

/** The opening words of a plain turn, by modifier. */
const TURN_PHRASES: Readonly<Record<string, string>> = {
  uturn: 'Make a U-turn',
  'sharp right': 'Make a sharp right',
  right: 'Turn right',
  'slight right': 'Bear right',
  straight: 'Go straight',
  'slight left': 'Bear left',
  left: 'Turn left',
  'sharp left': 'Make a sharp left',
}

/**
 * Reads a non-empty trimmed string.
 * @param value - The raw value.
 * @returns The string, or `undefined`.
 */
const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined

/**
 * The road a step travels on: its name, else its reference (e.g. `'I 80'`).
 * @param step - The raw OSRM step.
 * @returns The road label, or `undefined` when the road is unnamed.
 */
export const roadOf = (step: Record<string, unknown>): string | undefined =>
  text(step.name) ?? text(step.ref)

/**
 * Writes the English instruction for one OSRM step.
 *
 * Unknown maneuver types are worded like `turn`, as the OSRM API asks of
 * clients ("types unknown to the client should be handled like the turn type").
 *
 * @param step - The raw OSRM step (`maneuver`, `name`, `ref`, `rotary_name`).
 * @param position - The step's leg and the route's leg count.
 * @returns The instruction, e.g. `'Turn left onto Main Street'`.
 */
export const describeStep = (step: Record<string, unknown>, position: StepPosition): string => {
  const maneuver =
    typeof step.maneuver === 'object' && step.maneuver !== null
      ? (step.maneuver as Record<string, unknown>)
      : {}
  const type = text(maneuver.type)
  const modifier = text(maneuver.modifier)
  const side = sideOf(modifier)
  const road = roadOf(step)
  const onto = road ? ` onto ${road}` : ''

  switch (type) {
    case 'depart': {
      const heading = compassOf(maneuver.bearing_after)
      const start = heading ? `Head ${heading}` : 'Start'
      return road ? `${start} on ${road}` : start
    }
    case 'arrive': {
      const isLast = position.legIndex >= position.legCount - 1
      const where = isLast
        ? 'Arrive at your destination'
        : `Arrive at waypoint ${position.legIndex + 1}`
      if (side) return `${where}, on the ${side}`
      return modifier === 'straight' ? `${where}, straight ahead` : where
    }
    case 'new name':
      return road ? `Continue onto ${road}` : 'Continue'
    case 'continue':
    case 'notification':
      if (modifier === 'uturn') return `Make a U-turn${onto}`
      if (side) return `Continue ${side}${onto}`
      return road ? `Continue on ${road}` : 'Continue'
    case 'merge':
      return `Merge${side ? ` ${side}` : ''}${onto}`
    case 'on ramp':
    case 'ramp':
      return `Take the ramp${side ? ` on the ${side}` : ''}${onto}`
    case 'off ramp':
      return `Take the exit${side ? ` on the ${side}` : ''}${onto}`
    case 'fork':
      return `${side ? `Keep ${side}` : 'Go straight'} at the fork${onto}`
    case 'end of road':
      return `${side ? `Turn ${side}` : 'Continue'} at the end of the road${onto}`
    case 'use lane':
      return `${side ? `Keep ${side}` : 'Continue straight'}${onto}`
    case 'roundabout':
    case 'rotary': {
      const name = (type === 'rotary' && text(step.rotary_name)) || 'the roundabout'
      const exit = maneuver.exit
      const take =
        typeof exit === 'number' && Number.isInteger(exit) && exit > 0
          ? ` and take the ${ordinal(exit)} exit`
          : ''
      return `Enter ${name}${take}${onto}`
    }
    case 'roundabout turn':
      return `At the roundabout, ${side ? `turn ${side}` : 'go straight'}${onto}`
    case 'exit roundabout':
    case 'exit rotary':
      return `Exit the roundabout${onto}`
    default: {
      // Own keys only: a modifier such as 'constructor' must not reach Object.prototype.
      const phrase =
        modifier !== undefined && Object.hasOwn(TURN_PHRASES, modifier)
          ? TURN_PHRASES[modifier]
          : 'Continue'
      return `${phrase}${onto}`
    }
  }
}
