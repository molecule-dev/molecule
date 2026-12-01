/**
 * Environment variables secrets provider.
 *
 * Reads secrets from .env files and process.env.
 *
 * @module
 */

import { randomUUID } from 'node:crypto'
import { access, constants, lstat, open, readFile, realpath, rename, rm } from 'node:fs/promises'

import type { SecretsProvider } from '@molecule/api-secrets'

/**
 * Parses a `.env` file string into key-value pairs. Handles comments, quoted values
 * (single and double), and escape sequences (`\n`, `\r`, `\t`, `\\`) in double-quoted values.
 * @param content - The raw `.env` file content.
 * @returns A record of environment variable key-value pairs.
 */
function parseEnvFile(content: string): Record<string, string> {
  const result: Record<string, string> = Object.create(null)

  for (const line of content.split('\n')) {
    // Skip empty lines and comments
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue

    // Parse key=value (handle quotes)
    const match = trimmed.match(/^([^=]+)=(.*)$/)
    if (match) {
      const key = match[1].trim()
      let value = match[2].trim()

      // Remove surrounding quotes
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1)
      }

      // Handle escape sequences in double-quoted values
      if (match[2].trim().startsWith('"')) {
        value = value.replace(/\\([nrt"\\])/g, (_, character: string) => {
          if (character === 'n') return '\n'
          if (character === 'r') return '\r'
          if (character === 't') return '\t'
          return character
        })
      }

      result[key] = value
    }
  }

  return result
}

/**
 * Serializes a record of key-value pairs into `.env` file format. Values containing
 * newlines, spaces, or quotes are automatically double-quoted with escape sequences.
 * @param values - The key-value pairs to serialize.
 * @returns A `.env`-formatted string with one `KEY=value` per line.
 */
function serializeEnvFile(values: Record<string, string>): string {
  const lines: string[] = []

  for (const [key, value] of Object.entries(values)) {
    // Quote values that contain special characters
    if (/[\s"'#\\]/u.test(value)) {
      const escaped = value
        .replace(/\\/g, '\\\\')
        .replace(/\n/g, '\\n')
        .replace(/\r/g, '\\r')
        .replace(/\t/g, '\\t')
        .replace(/"/g, '\\"')
      lines.push(`${key}="${escaped}"`)
    } else {
      lines.push(`${key}=${value}`)
    }
  }

  return lines.join('\n') + '\n'
}

/**
 * Options for env provider.
 */
export interface EnvProviderOptions {
  /**
   * Path to the .env file. Ignored when `layers` is provided.
   * @default '.env'
   */
  path?: string

  /**
   * Whether to load the .env file on initialization.
   * @default true
   */
  autoLoad?: boolean

  /**
   * Whether to override existing environment variables.
   * @default false
   */
  override?: boolean

  /**
   * Array of `.env` file paths to load in order. Later files override
   * earlier ones. When provided, `path` is ignored.
   *
   * @example
   * ```typescript
   * createEnvProvider({
   *   layers: ['.env', '.env.staging', '.env.staging.feat-login'],
   * })
   * ```
   */
  layers?: string[]
}

/**
 * Creates an environment variables secrets provider that reads from a `.env` file and `process.env`.
 * Supports get/set/delete with file persistence, and `syncToEnv` to copy `.env` values into `process.env`.
 * @param options - Path to `.env` file (default `'.env'`), auto-load flag, and override behavior.
 * @returns A `SecretsProvider` backed by `.env` files and `process.env`.
 */
export function createEnvProvider(options: EnvProviderOptions = {}): SecretsProvider {
  const layers = options.layers ?? [options.path ?? '.env']
  const envPath = layers[layers.length - 1]
  const override = options.override ?? false

  let envFileCache: Promise<Record<string, string>> | undefined
  let writes = Promise.resolve()

  /** Reads an optional env file, propagating errors other than its absence. */
  async function readLayer(path: string): Promise<Record<string, string>> {
    try {
      return parseEnvFile(await readFile(path, 'utf8'))
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
        return Object.create(null)
      throw error
    }
  }

  /** Returns a value only when the environment owns the requested entry. */
  function fromEnvironment(key: string): string | undefined {
    return Object.hasOwn(process.env, key) ? process.env[key] : undefined
  }

  /** Replaces the actual writable file while preserving a configured symbolic link. */
  async function writablePath(): Promise<string> {
    try {
      await lstat(envPath)
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return envPath
      throw error
    }
    const target = await realpath(envPath)
    await access(target, constants.W_OK)
    return target
  }

  /**
   * Loads and caches the merged `.env` file contents from all layers.
   * Later layers override earlier ones. Returns the cached result on subsequent calls.
   * @returns The merged key-value pairs from all `.env` layers, or an empty record if none exist.
   */
  function loadEnvFile(): Promise<Record<string, string>> {
    envFileCache ??= Promise.all(layers.map(readLayer)).then(
      (records) => Object.assign(Object.create(null), ...records),
      (error: unknown) => {
        envFileCache = undefined
        throw error
      },
    )
    return envFileCache
  }

  /** Atomically changes the writable layer and refreshes the process environment. */
  function update(key: string, value: string | undefined): Promise<void> {
    if (!key || /[^A-Za-z0-9_]/.test(key) || /^[0-9]/.test(key)) {
      return Promise.reject(new TypeError('Invalid environment variable name.'))
    }
    if (value?.includes('\0'))
      return Promise.reject(new TypeError('Environment variables cannot contain NUL.'))
    // Serialize writes and persist only the writable layer. The cache and
    // process environment move forward after the private file is in place.
    const write = writes.then(async () => {
      const target = await writablePath()
      const current = await readLayer(target)
      if (value === undefined) delete current[key]
      else current[key] = value
      const tempPath = `${target}.${randomUUID()}.tmp`
      const handle = await open(tempPath, 'wx', 0o600)
      try {
        try {
          await handle.writeFile(serializeEnvFile(current))
        } finally {
          await handle.close()
        }
        await rename(tempPath, target)
      } catch (error) {
        await rm(tempPath, { force: true })
        throw error
      }
      envFileCache = undefined
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    })
    writes = write.catch((_error) => {
      /* The caller receives the original rejection. */
    })
    return write
  }

  return {
    name: 'env',

    async get(key: string): Promise<string | undefined> {
      // Check process.env first (unless override is set)
      if (!override && Object.hasOwn(process.env, key)) {
        return fromEnvironment(key)
      }

      // Then check .env file
      const envFile = await loadEnvFile()
      if (envFile[key] !== undefined) {
        return envFile[key]
      }

      // Fall back to process.env
      return fromEnvironment(key)
    },

    async getMany(keys: string[]): Promise<Record<string, string | undefined>> {
      const envFile = await loadEnvFile()
      const result: Record<string, string | undefined> = Object.create(null)

      for (const key of keys) {
        if (!override && Object.hasOwn(process.env, key)) {
          result[key] = fromEnvironment(key)
        } else if (envFile[key] !== undefined) {
          result[key] = envFile[key]
        } else {
          result[key] = fromEnvironment(key)
        }
      }

      return result
    },

    async set(key: string, value: string): Promise<void> {
      await update(key, value)
    },

    async delete(key: string): Promise<void> {
      await update(key, undefined)
    },

    async isAvailable(): Promise<boolean> {
      return true // process.env is available even without a file.
    },

    async syncToEnv(keys: string[]): Promise<void> {
      const envFile = await loadEnvFile()

      for (const key of keys) {
        const value = envFile[key]
        if (value !== undefined && (override || !Object.hasOwn(process.env, key))) {
          process.env[key] = value
        }
      }
    },
  }
}

/** Default env provider instance, reading from `.env` in the current working directory. */
export const provider: SecretsProvider = createEnvProvider()
