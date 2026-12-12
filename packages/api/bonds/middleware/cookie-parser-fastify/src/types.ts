import type { SetCookie } from 'cookie'

/** Cookie response options, using Express's millisecond max-age input. */
export interface CookieOptions extends Omit<SetCookie, 'name' | 'value'> {
  /** Encode the value for the wire, defaulting to encodeURIComponent. */
  encode?: (value: string) => string
  /** Sign using the secret installed by the incoming cookie parser. */
  signed?: boolean
}
