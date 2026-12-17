/**
 * `@molecule/app-phone-verification-react` cases: `<PhoneVerification>` status
 * row and `<PhoneVerificationModal>` two-step SMS verification flow.
 *
 * @module
 */

import type { FeatureCases } from '../spec.js'

const httpContext = { http: [] }

/** `@molecule/app-phone-verification-react`. */
export const phoneVerificationFeature: FeatureCases = {
  package: '@molecule/app-phone-verification-react',
  composition: 'app',
  families: [
    {
      component: 'PhoneVerification',
      cases: [
        {
          name: 'empty unverified state with child note',
          callbacks: ['onVerified'],
          children: ['Used for account recovery.'],
          context: httpContext,
        },
        {
          name: 'unverified phone shows badge and verify action',
          props: {
            phone: '+14155552671',
            verified: false,
          },
          callbacks: ['onVerified'],
          context: httpContext,
        },
        {
          name: 'verified phone shows verified badge and change action',
          props: {
            phone: '+14155552671',
            verified: true,
            requirePasswordOnChange: true,
          },
          callbacks: ['onVerified'],
          context: httpContext,
        },
        {
          name: 'disabled trigger button',
          props: {
            phone: '+14155552671',
            disabled: true,
          },
          callbacks: ['onVerified'],
          context: httpContext,
        },
      ],
    },
    {
      component: 'PhoneVerificationModal',
      cases: [
        {
          name: 'closed modal renders nothing',
          props: { open: false },
          callbacks: ['onClose', 'onVerified'],
          context: httpContext,
        },
        {
          name: 'open initial phone step',
          props: {
            open: true,
            initialPhone: '+14155552671',
          },
          callbacks: ['onClose', 'onVerified'],
          context: httpContext,
        },
        {
          name: 'open change step with password and two-factor re-authentication',
          props: {
            open: true,
            isChanging: true,
            requirePassword: true,
            requireTwoFactor: true,
          },
          callbacks: ['onClose', 'onVerified'],
          context: httpContext,
        },
      ],
    },
  ],
}
