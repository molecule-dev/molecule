/**
 * TaxJar secret definitions — self-registered at import time so the runtime
 * secrets registry (`@molecule/api-secrets`) can drive boot-time configuration
 * reports and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the TaxJar sales tax bond. */
export const taxTaxjarSecretDefinitions: SecretDefinition[] = [
  {
    key: 'TAXJAR_API_KEY',
    description:
      'TaxJar API token — TaxJar app → Account → SmartCalcs API. Server-side only: it is sent as a Bearer header and bills your TaxJar plan, so never send it to the browser. A sandbox token only works with TAXJAR_SANDBOX=true.',
    helpUrl: 'https://developers.taxjar.com/api/guides/#authentication',
    required: true,
    example: 'your-taxjar-api-token',
  },
  {
    key: 'TAXJAR_SANDBOX',
    description:
      "TaxJar sandbox switch — Optional. 'true' (or 1 / yes / on) sends requests to https://api.sandbox.taxjar.com/v2 with a sandbox token; 'false' (or 0 / no / off, or unset) uses https://api.taxjar.com/v2. Ignored when TAXJAR_BASE_URL is set.",
    helpUrl: 'https://developers.taxjar.com/api/reference/#sandbox-environment',
    required: false,
    example: 'true',
  },
  {
    key: 'TAXJAR_BASE_URL',
    description:
      'TaxJar API base URL — Optional. Replaces https://api.taxjar.com/v2 (an egress proxy or a test double); /taxes and /rates/<zip> are appended.',
    helpUrl: 'https://developers.taxjar.com/api/reference/',
    required: false,
    example: 'https://api.taxjar.com/v2',
  },
]

registerSecrets(taxTaxjarSecretDefinitions)
