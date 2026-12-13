/**
 * Basic regex for determining whether or not a value is a valid email address string.
 *
 * Accepts `unknown` and acts as a TypeScript type guard (`value is string`).
 *
 * @param value - The value to check.
 * @param strict - Whether to use the stricter RFC-style pattern.
 * @returns `true` if `value` is a valid email string.
 */
export const isEmail = (value: unknown, strict?: boolean): value is string =>
  typeof value === 'string' &&
  (strict
    ? // eslint-disable-next-line no-useless-escape
      /^(([^<>()\[\]\\.,;:\s@"]+(\.[^<>()\[\]\\.,;:\s@"]+)*)|(".+"))@(((\[|)[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}(\]|))|(([a-zA-Z\-0-9]+\.)+[a-zA-Z]{2,}))$/.test(
        value,
      )
    : /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value))
