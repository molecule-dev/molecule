const TYPES: Readonly<Record<string, string>> = {
  SUBSCRIBED: 'renewed',
  DID_RENEW: 'renewed',
  DID_CHANGE_RENEWAL_STATUS: 'renewed',
  DID_CHANGE_RENEWAL_PREF: 'renewed',
  OFFER_REDEEMED: 'renewed',
  PRICE_INCREASE: 'renewed',
  RENEWAL_EXTENDED: 'renewed',
  REFUND_REVERSED: 'renewed',
  INITIAL_BUY: 'renewed',
  INTERACTIVE_RENEWAL: 'renewed',
  DID_RECOVER: 'renewed',
  PRICE_INCREASE_CONSENT: 'renewed',
  DID_FAIL_TO_RENEW: 'expired',
  EXPIRED: 'expired',
  GRACE_PERIOD_EXPIRED: 'expired',
  CANCEL: 'canceled',
  REFUND: 'refund',
  REVOKE: 'canceled',
}

/** Map an authenticated App Store event to the shared payment vocabulary. */
export function subscriptionEvent(event: string): string {
  return Object.hasOwn(TYPES, event) ? TYPES[event]! : event.toLowerCase()
}
