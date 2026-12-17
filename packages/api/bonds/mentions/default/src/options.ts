/**
 * Validation of the text and options every method receives. Invalid input
 * throws rather than silently parsing or escaping less.
 *
 * @module
 */

import type {
  MentionFormat,
  MentionMatch,
  MentionParseOptions,
  MentionRenderOptions,
} from '@molecule/api-mentions'
import { MENTION_FORMATS } from '@molecule/api-mentions'

const PACKAGE = '@molecule/api-mentions-default'

/** Parse options with their defaults applied. */
export interface ResolvedParseOptions {
  /** Result limit; `Infinity` when unset. */
  maxMentions: number
  /** Whether mentions in Markdown code are skipped. */
  ignoreCodeBlocks: boolean
}

/** Render options with their defaults applied. */
export interface ResolvedRenderOptions extends ResolvedParseOptions {
  /** The output format. */
  format: MentionFormat
  /** The link URL builder, if any. */
  urlTemplate: ((match: MentionMatch) => string) | undefined
}

const describe = (value: unknown): string =>
  value === null ? 'null' : Array.isArray(value) ? 'an array' : typeof value

/**
 * Throws unless `text` is a string.
 *
 * @param text - The value passed as the text.
 * @param method - The method name, for the error message.
 * @throws {TypeError} If `text` is not a string.
 */
export const assertText: (text: unknown, method: string) => asserts text is string = (
  text,
  method,
) => {
  if (typeof text !== 'string') {
    throw new TypeError(
      `${PACKAGE}: ${method}() expects text to be a string, got ${describe(text)}.`,
    )
  }
}

const assertOptionsObject = (options: unknown, method: string): void => {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new TypeError(
      `${PACKAGE}: ${method}() expects options to be an object, got ${describe(options)}.`,
    )
  }
}

/**
 * Applies the parse-option defaults and validates the values.
 *
 * @param options - The caller's options.
 * @param method - The method name, for error messages.
 * @returns The resolved options.
 * @throws {TypeError} If `options` is not an object, or a value has the wrong type.
 * @throws {RangeError} If `maxMentions` is not a whole number ≥ 0.
 */
export const resolveParseOptions = (
  options: MentionParseOptions | undefined,
  method: string,
): ResolvedParseOptions => {
  if (options === undefined) return { maxMentions: Infinity, ignoreCodeBlocks: true }
  assertOptionsObject(options, method)

  const { maxMentions, ignoreCodeBlocks } = options
  if (maxMentions !== undefined) {
    if (typeof maxMentions !== 'number') {
      throw new TypeError(
        `${PACKAGE}: ${method}() expects maxMentions to be a number, got ${describe(maxMentions)}.`,
      )
    }
    if (!Number.isSafeInteger(maxMentions) || maxMentions < 0) {
      throw new RangeError(
        `${PACKAGE}: ${method}() expects maxMentions to be a whole number ≥ 0, got ${String(maxMentions)}.`,
      )
    }
  }
  if (ignoreCodeBlocks !== undefined && typeof ignoreCodeBlocks !== 'boolean') {
    throw new TypeError(
      `${PACKAGE}: ${method}() expects ignoreCodeBlocks to be a boolean, got ${describe(ignoreCodeBlocks)}.`,
    )
  }
  return {
    maxMentions: maxMentions ?? Infinity,
    ignoreCodeBlocks: ignoreCodeBlocks !== false,
  }
}

const isFormat = (value: unknown): value is MentionFormat =>
  MENTION_FORMATS.some((format) => format === value)

/**
 * Applies the render-option defaults (format `'html'`) and validates the values.
 *
 * @param options - The caller's options.
 * @returns The resolved options.
 * @throws {TypeError} If `options` is not an object, `format` is unknown, or
 *   `urlTemplate` is not a function.
 * @throws {RangeError} If `maxMentions` is not a whole number ≥ 0.
 */
export const resolveRenderOptions = (
  options: MentionRenderOptions | undefined,
): ResolvedRenderOptions => {
  const parse = resolveParseOptions(options, 'render')
  const format = options?.format ?? 'html'
  if (!isFormat(format)) {
    const got: unknown = format
    throw new TypeError(
      `${PACKAGE}: render() format must be one of ${MENTION_FORMATS.map((f) => `'${f}'`).join(', ')}, got ${
        typeof got === 'string' ? `'${got}'` : describe(got)
      }.`,
    )
  }
  const urlTemplate = options?.urlTemplate
  if (urlTemplate !== undefined && typeof urlTemplate !== 'function') {
    throw new TypeError(
      `${PACKAGE}: render() expects urlTemplate to be a function, got ${describe(urlTemplate)}.`,
    )
  }
  return { ...parse, format, urlTemplate }
}
