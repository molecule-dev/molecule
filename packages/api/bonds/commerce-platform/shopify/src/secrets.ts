/**
 * Shopify secret definitions — self-registered at import time so the runtime
 * secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the Shopify commerce platform bond. */
export const commercePlatformShopifySecretDefinitions: SecretDefinition[] = [
  {
    key: 'SHOPIFY_STORE_DOMAIN',
    description:
      "Shopify store domain — the store's permanent myshopify.com hostname ONLY, e.g. my-store.myshopify.com (Shopify admin → Settings → Domains). No https://, no path, no trailing slash, and not a custom domain such as shop.example.com.",
    helpUrl: 'https://help.shopify.com/en/manual/domains',
    required: true,
    pattern: '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.myshopify\\.com$',
    example: 'my-store.myshopify.com',
  },
  {
    key: 'SHOPIFY_ACCESS_TOKEN',
    description:
      'Shopify Admin API access token (starts with shpat_) of a custom app created in the Shopify admin before December 1, 2026. Apps created since then show no token: set SHOPIFY_CLIENT_ID and SHOPIFY_CLIENT_SECRET instead and the bond fetches and refreshes its own token. One of this or SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET must be set. Grant read_products, read_orders and read_customers. Server-side only: never send it to the browser.',
    helpUrl: 'https://shopify.dev/docs/apps/build/authentication-authorization/access-tokens',
    required: false,
    example: 'shpat_...',
  },
  {
    key: 'SHOPIFY_CLIENT_ID',
    description:
      'Shopify app client ID — Dev Dashboard → your app → Settings → Client ID. With SHOPIFY_CLIENT_SECRET, the bond exchanges it for a 24-hour Admin API token (client credentials grant) and refreshes it itself; the app must be installed on the store and belong to the same Shopify organization. One of this pair or SHOPIFY_ACCESS_TOKEN must be set.',
    helpUrl:
      'https://shopify.dev/docs/apps/build/authentication-authorization/client-credentials-grant',
    required: false,
    example: '00000000000000000000000000000000',
  },
  {
    key: 'SHOPIFY_CLIENT_SECRET',
    description:
      "Shopify app client secret — Dev Dashboard → your app → Settings → Client secret. Used with SHOPIFY_CLIENT_ID to fetch Admin API tokens, and to verify webhook signatures when SHOPIFY_WEBHOOK_SECRET is not set (Shopify signs your app's webhooks with it). Server-side only.",
    helpUrl:
      'https://shopify.dev/docs/apps/build/authentication-authorization/client-credentials-grant',
    required: false,
    example: 'shpss_...',
  },
  {
    key: 'SHOPIFY_WEBHOOK_SECRET',
    description:
      "Shopify webhook signing secret — Optional. Only needed for verifyWebhookSignature(): your app's client secret, or for webhooks created in the Shopify admin under Settings → Notifications, the signing key shown on that page. Defaults to SHOPIFY_CLIENT_SECRET. Server-side only.",
    helpUrl: 'https://shopify.dev/docs/apps/build/webhooks/verify-deliveries',
    required: false,
    example: 'shpss_...',
  },
  {
    key: 'SHOPIFY_API_VERSION',
    description:
      'Shopify Admin API version — Optional. A YYYY-MM release (e.g. 2026-10) or unstable; defaults to 2025-04. Shopify serves a retired version with its oldest supported one.',
    helpUrl: 'https://shopify.dev/docs/api/usage/versioning',
    required: false,
    pattern: '^(?:\\d{4}-\\d{2}|unstable)$',
    example: '2025-04',
  },
  {
    key: 'SHOPIFY_BASE_URL',
    description:
      'Shopify API origin — Optional. Replaces https://<SHOPIFY_STORE_DOMAIN> (an egress proxy or a test double); /admin/api/<version>/graphql.json is appended. Must be https, except for localhost.',
    helpUrl: 'https://shopify.dev/docs/api/admin-graphql',
    required: false,
    example: 'https://my-store.myshopify.com',
  },
]

registerSecrets(commercePlatformShopifySecretDefinitions)
