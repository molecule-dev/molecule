/**
 * Google Analytics 4 endpoint constants.
 *
 * @module
 */

/**
 * Default base URL of Google's gtag.js loader. The provider requests
 * `<scriptUrl>?id=<measurementId>`; override it with the `scriptUrl` option.
 */
export const GA4_DEFAULT_SCRIPT_URL = 'https://www.googletagmanager.com/gtag/js'

/**
 * Shape of a GA4 measurement ID: `G-` followed by letters and digits. Universal Analytics
 * (`UA-`), Tag Manager (`GTM-`) and Google Ads (`AW-`) IDs do not match.
 */
export const GA4_MEASUREMENT_ID_PATTERN = /^G-[A-Z0-9]+$/
