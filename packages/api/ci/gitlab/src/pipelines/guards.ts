/**
 * Input checks and shell quoting shared by the pipeline factories. Every
 * value that ends up inside a generated shell command or GitLab expression is
 * either validated here or shell-quoted, so a typo fails at generation time
 * with a message naming the option — never as a broken pipeline on GitLab.
 *
 * @module
 */

import type { PackageManager } from './types.js'

/** Prefix of every error this package throws. */
const PREFIX = '@molecule/api-ci-gitlab'

/**
 * Throws an `Error` prefixed with the package name.
 *
 * @param message - What is wrong and how to fix it.
 * @throws {Error} Always (the return type is `never`).
 */
export const fail = (message: string): never => {
  throw new Error(`${PREFIX}: ${message}`)
}

/**
 * Checks a Docker image tag fragment (e.g. a Node.js version for `node:<tag>`).
 *
 * @param value - The tag.
 * @param label - Option name used in the error message.
 * @returns The tag.
 * @throws {Error} When the value is not a valid Docker tag.
 */
export const assertImageTag = (value: string, label: string): string => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(value)) {
    fail(
      `${label} must be a Docker image tag (letters, digits, "_", ".", "-"), got ${JSON.stringify(value)}`,
    )
  }
  return value
}

/**
 * Checks a CI/CD variable name (letters, digits and underscores, not starting with a digit).
 *
 * @param value - The variable name.
 * @param label - Option name used in the error message.
 * @returns The name.
 * @throws {Error} When the name is not a valid variable name.
 */
export const assertVariableName = (value: string, label: string): string => {
  if (typeof value !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) {
    fail(
      `${label} must be a CI/CD variable name ([A-Za-z_][A-Za-z0-9_]*), got ${JSON.stringify(value)}`,
    )
  }
  return value
}

/**
 * Checks a branch name used inside a `rules:if` string comparison.
 *
 * @param value - The branch name.
 * @param label - Option name used in the error message.
 * @returns The branch name.
 * @throws {Error} When the name contains characters that would break the expression.
 */
export const assertBranchName = (value: string, label: string): string => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9._/-]*$/.test(value)) {
    fail(
      `${label} must be a branch name (letters, digits, ".", "_", "/", "-"), got ${JSON.stringify(value)}`,
    )
  }
  return value
}

/**
 * Converts a regex source into a GitLab `=~` literal (`/source/`), escaping
 * bare slashes. GitLab evaluates these with RE2, which has no lookarounds or
 * backreferences — those are rejected here instead of failing on GitLab.
 *
 * @param source - Regex source without delimiters, e.g. `'^v\\d+'`.
 * @param label - Option name used in the error message.
 * @returns The `/…/` literal.
 * @throws {Error} When the source is empty, multi-line, invalid or uses unsupported syntax.
 */
export const toRegexLiteral = (source: string, label: string): string => {
  if (typeof source !== 'string' || source === '' || /[\r\n]/.test(source)) {
    fail(`${label} must be a non-empty single-line regular expression`)
  }
  if (/\(\?<?[=!]/.test(source) || /\\[1-9]/.test(source)) {
    fail(`${label} uses lookarounds or backreferences, which GitLab's RE2 engine does not support`)
  }
  try {
    new RegExp(source)
  } catch (error) {
    fail(`${label} is not a valid regular expression: ${(error as Error).message}`)
  }
  let escaped = ''
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]
    if (char === '\\' && index + 1 < source.length) {
      escaped += char + source[index + 1]
      index += 1
    } else {
      escaped += char === '/' ? '\\/' : char
    }
  }
  return `/${escaped}/`
}

/**
 * Normalizes and checks a repository-relative path (strips `./` and trailing slashes).
 *
 * @param value - The path.
 * @param label - Option name used in the error message.
 * @returns The normalized path (`'.'` for the repository root).
 * @throws {Error} When the path is absolute, escapes the repository, or is multi-line.
 */
export const assertRelativePath = (value: string, label: string): string => {
  if (typeof value !== 'string' || value.trim() === '' || /[\r\n\0]/.test(value)) {
    fail(`${label} must be a non-empty single-line path`)
  }
  if (value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value)) {
    fail(`${label} must be relative to the repository root, got ${JSON.stringify(value)}`)
  }
  const normalized = value.replace(/^(\.\/)+/, '').replace(/\/+$/, '') || '.'
  if (normalized.split('/').includes('..')) {
    fail(`${label} must stay inside the repository (no ".."), got ${JSON.stringify(value)}`)
  }
  return normalized
}

/**
 * Checks a static environment name (GitLab allows letters, digits, spaces, `-`, `_`, `/`).
 *
 * @param value - The environment name.
 * @param label - Option name used in the error message.
 * @returns The name.
 * @throws {Error} When the name is empty or contains other characters.
 */
export const assertEnvironmentName = (value: string, label: string): string => {
  if (
    typeof value !== 'string' ||
    !/^[A-Za-z0-9_ /-]+$/.test(value) ||
    !/[A-Za-z0-9]/.test(value) ||
    value !== value.trim() ||
    value.startsWith('/') ||
    value.endsWith('/')
  ) {
    fail(
      `${label} must be an environment name (letters, digits, spaces, "-", "_", "/"), got ${JSON.stringify(value)}`,
    )
  }
  return value
}

/**
 * Checks the package manager at runtime (JavaScript callers bypass the type).
 *
 * @param value - The requested package manager.
 * @returns `'npm'` when omitted, otherwise the validated value.
 * @throws {Error} For anything other than `'npm'` or `'pnpm'`.
 */
export const resolvePackageManager = (value: PackageManager | undefined): PackageManager => {
  if (value === undefined) return 'npm'
  if (value !== 'npm' && value !== 'pnpm') {
    fail(`packageManager must be "npm" or "pnpm", got ${JSON.stringify(value)}`)
  }
  return value
}

/**
 * Quotes a literal for POSIX `sh`: safe words stay bare, anything else is
 * single-quoted (`'` becomes `'\''`), so no value can inject shell syntax.
 *
 * @param value - The literal.
 * @returns The shell word.
 */
export const shellQuote = (value: string): string =>
  /^[A-Za-z0-9._/@%+=:,-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`

/**
 * Lowercase slug for job names and image tags (`'EU Production'` → `'eu-production'`).
 *
 * @param value - Any name.
 * @returns The slug (`[a-z0-9-]`, no edge dashes).
 */
export const slug = (value: string): string =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
