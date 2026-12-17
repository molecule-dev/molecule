/**
 * OSRM directions secret definitions — self-registered at import time so
 * the runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * OSRM needs no credentials; these are the server addresses. All are
 * optional: driving works against the public demo server out of the box.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the OSRM directions bond. */
export const directionsOsrmSecretDefinitions: SecretDefinition[] = [
  {
    key: 'OSRM_BASE_URL',
    description:
      'OSRM server URL — Optional. Your self-hosted osrm-routed (or a proxy in front of one instance per profile); defaults to the public demo server https://router.project-osrm.org, which is car-only, rate limited and not for production use.',
    helpUrl: 'https://github.com/Project-OSRM/osrm-backend#quick-start',
    required: false,
    example: 'http://osrm:5000',
  },
  {
    key: 'OSRM_DRIVING_BASE_URL',
    description:
      'OSRM server for driving routes — Optional. An osrm-routed instance built with the car profile; overrides OSRM_BASE_URL for driving.',
    helpUrl: 'https://github.com/Project-OSRM/osrm-backend#quick-start',
    required: false,
    example: 'http://osrm-car:5000',
  },
  {
    key: 'OSRM_WALKING_BASE_URL',
    description:
      'OSRM server for walking routes — One osrm-routed instance serves only the profile its data was built with, and the public demo server is car-only, so walking needs a server built with the foot profile (or OSRM_BASE_URL pointing at a proxy that routes /walking/ to one).',
    helpUrl: 'https://github.com/Project-OSRM/osrm-backend#quick-start',
    required: false,
    example: 'http://osrm-foot:5000',
  },
  {
    key: 'OSRM_CYCLING_BASE_URL',
    description:
      'OSRM server for cycling routes — One osrm-routed instance serves only the profile its data was built with, and the public demo server is car-only, so cycling needs a server built with the bicycle profile (or OSRM_BASE_URL pointing at a proxy that routes /cycling/ to one).',
    helpUrl: 'https://github.com/Project-OSRM/osrm-backend#quick-start',
    required: false,
    example: 'http://osrm-bike:5000',
  },
]

registerSecrets(directionsOsrmSecretDefinitions)
