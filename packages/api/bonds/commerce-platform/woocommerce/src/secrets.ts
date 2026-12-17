/**
 * WooCommerce secret definitions — self-registered at import time so the
 * runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the WooCommerce commerce platform bond. */
export const commercePlatformWooCommerceSecretDefinitions: SecretDefinition[] = [
  {
    key: 'WOOCOMMERCE_URL',
    description:
      "WooCommerce store URL — the WordPress site's address exactly as Settings → General → Site Address shows it, e.g. https://shop.example.com (include the subdirectory if WordPress lives in one). https:// is required: the API keys travel in every request. Do not add /wp-json — the bond appends /wp-json/wc/v3 itself.",
    helpUrl: 'https://woocommerce.github.io/woocommerce-rest-api-docs/#authentication',
    required: true,
    pattern:
      '^(?:https://[^\\s?#@]+|http://(?:localhost|127(?:\\.\\d{1,3}){3}|\\[::1\\])(?::\\d+)?(?:/[^\\s?#]*)?)$',
    example: 'https://shop.example.com',
  },
  {
    key: 'WOOCOMMERCE_CONSUMER_KEY',
    description:
      'WooCommerce REST API consumer key (starts with ck_) — WooCommerce → Settings → Advanced → REST API → Add key, with Read permission, for a user who can manage WooCommerce (an Administrator or Shop manager). Server-side only: never send it to the browser.',
    helpUrl: 'https://woocommerce.com/document/woocommerce-rest-api/',
    required: true,
    pattern: '^ck_[0-9a-f]{40}$',
    example: 'ck_...',
  },
  {
    key: 'WOOCOMMERCE_CONSUMER_SECRET',
    description:
      'WooCommerce REST API consumer secret (starts with cs_) — shown once beside the consumer key when you create it under WooCommerce → Settings → Advanced → REST API. Server-side only: never send it to the browser.',
    helpUrl: 'https://woocommerce.com/document/woocommerce-rest-api/',
    required: true,
    pattern: '^cs_[0-9a-f]{40}$',
    example: 'cs_...',
  },
  {
    key: 'WOOCOMMERCE_WEBHOOK_SECRET',
    description:
      'WooCommerce webhook secret — Optional. Only needed for verifyWebhookSignature(): the Secret field of the webhook under WooCommerce → Settings → Advanced → Webhooks (or the secret you passed when creating it through the API). Server-side only.',
    helpUrl: 'https://woocommerce.com/document/webhooks/',
    required: false,
  },
  {
    key: 'WOOCOMMERCE_BASE_URL',
    description:
      'WooCommerce API root — Optional. Replaces <WOOCOMMERCE_URL>/wp-json/wc/v3 (an egress proxy, a test double, or a site whose REST prefix is not /wp-json); /products, /orders, … are appended. Must be https, except for localhost.',
    helpUrl: 'https://woocommerce.github.io/woocommerce-rest-api-docs/',
    required: false,
    example: 'https://shop.example.com/wp-json/wc/v3',
  },
]

registerSecrets(commercePlatformWooCommerceSecretDefinitions)
