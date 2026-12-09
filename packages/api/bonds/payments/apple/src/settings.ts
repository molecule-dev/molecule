import { get, hasProvider } from '@molecule/api-config'

/** Read App Store settings from the configured application, with environment defaults. */
export function appleSetting(name: string, defaultValue: string): string {
  const fallback = process.env[name] ?? defaultValue
  return hasProvider() ? (get<string>(name, fallback) ?? fallback) : fallback
}
