/**
 * MCP HTTP bond configuration — self-registered at import time so the runtime
 * secrets registry (`@molecule/api-secrets`) lists it in boot-time
 * configuration reports. Nothing here is required: the bond runs with no
 * environment at all.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Environment settings read by the MCP Streamable HTTP bond. */
export const mcpHttpSecretDefinitions: SecretDefinition[] = [
  {
    key: 'MCP_ALLOWED_ORIGINS',
    description:
      'MCP allowed origins — Optional. Comma-separated browser origins allowed to call the MCP endpoint (for a web-based MCP client). Requests without an Origin header (desktop and server MCP clients) are always allowed; any other origin is rejected.',
    helpUrl: 'https://modelcontextprotocol.io/specification/2025-03-26/basic/transports',
    required: false,
    example: 'https://app.example.com,http://localhost:6274',
  },
]

registerSecrets(mcpHttpSecretDefinitions)
