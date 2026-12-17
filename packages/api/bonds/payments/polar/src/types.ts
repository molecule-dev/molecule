/**
 * Type definitions for the Polar payment provider.
 *
 * The `Polar*` interfaces describe Polar's wire format (snake_case, exactly as
 * the REST API and webhooks send it) and list only the fields this bond reads.
 * Polar returns many more; they are all preserved on the parsed objects.
 *
 * @module
 */

export type {
  NormalizedSubscription,
  PaymentProvider,
  SubscriptionStatus,
  SubscriptionUpdateResult,
  VerifiedSubscription,
  WebhookEvent,
} from '@molecule/api-payments'

/**
 * A Polar metadata object: up to 50 keys of at most 40 characters, each holding
 * a string (at most 500 characters), a number or a boolean.
 */
export type PolarMetadata = Record<string, string | number | boolean>

/**
 * The customer embedded in a Polar subscription.
 *
 * @see https://polar.sh/docs/concepts/customers
 */
export interface PolarCustomer {
  /** Polar's customer id (a UUID). */
  id: string
  /** The id of this customer in YOUR system, set from `external_customer_id` at checkout. */
  external_id?: string | null
  /** The customer's email address. */
  email?: string | null
}

/**
 * One price of a Polar product or subscription.
 */
export interface PolarPrice {
  /** Polar's price id (a UUID). */
  id: string
  /**
   * How the price is charged: `fixed`, `custom`, `seat_based`, `unit_based`,
   * `metered_unit` or `metered_tiers`. Only `seat_based` and `unit_based`
   * prices are sold by quantity.
   */
  amount_type?: string
}

/**
 * A Polar product, as returned by `GET /v1/products/{id}`.
 *
 * @see https://polar.sh/docs/api-reference/current/products/get-product
 */
export interface PolarProduct {
  /** Polar's product id (a UUID). */
  id: string
  /** The product's display name. */
  name?: string
  /** `true` for a subscription product, `false` for a one-time purchase. */
  is_recurring?: boolean
  /** Whether the product is archived and can no longer be bought. */
  is_archived?: boolean
  /** The product's prices. */
  prices?: PolarPrice[]
}

/**
 * A Polar subscription, as returned by `GET /v1/subscriptions/{id}` and carried
 * as `data` on every `subscription.*` webhook.
 *
 * @see https://polar.sh/docs/api-reference/current/subscriptions/get-subscription
 */
export interface PolarSubscription {
  /** Polar's subscription id (a UUID). */
  id: string
  /**
   * `incomplete`, `incomplete_expired`, `trialing`, `active`, `past_due`,
   * `canceled`, `unpaid`, `paused` or `trial_ended`. Only `active` and
   * `trialing` confer access; a subscription canceled AT PERIOD END stays
   * `active` until `current_period_end`.
   */
  status: string
  /** Polar's id for the customer who owns the subscription. */
  customer_id: string
  /** The product the subscription is on. */
  product_id: string
  /** ISO 8601 start of the current billing period. */
  current_period_start?: string | null
  /** ISO 8601 end of the current billing period. */
  current_period_end?: string | null
  /** ISO 8601 end of the trial, or `null` when there is none. */
  trial_end?: string | null
  /** `true` when the subscription will end at `current_period_end` instead of renewing. */
  cancel_at_period_end?: boolean
  /** ISO 8601 time the cancellation was requested, or `null`. */
  canceled_at?: string | null
  /** ISO 8601 time the subscription is scheduled to end, or `null`. */
  ends_at?: string | null
  /** ISO 8601 time the subscription actually ended, or `null` while it is running. */
  ended_at?: string | null
  /** The checkout session that created the subscription, or `null`. */
  checkout_id?: string | null
  /** Seats bought, on a seat-based price; `null` otherwise. */
  seats?: number | null
  /** Units bought, on a unit-based price; `null` otherwise. */
  units?: number | null
  /** The customer who owns the subscription. */
  customer?: PolarCustomer
  /** The prices the subscription is billed at. */
  prices?: PolarPrice[]
  /** Metadata copied from the checkout that created the subscription. */
  metadata?: PolarMetadata
}

/**
 * A Polar checkout session, as returned by `POST /v1/checkouts/` and
 * `GET /v1/checkouts/{id}`.
 *
 * @see https://polar.sh/docs/api-reference/current/checkouts/get-checkout-session
 */
export interface PolarCheckout {
  /** Polar's checkout session id (a UUID) — what replaces `{CHECKOUT_ID}` in the success URL. */
  id: string
  /**
   * `open`, `confirmed` (payment submitted and still processing), `succeeded`,
   * `failed` or `expired`. Only `succeeded` means the buyer paid.
   */
  status: string
  /** The hosted checkout page to send the buyer to. */
  url?: string
  /** Polar's id for the paying customer, once known. */
  customer_id?: string | null
  /** The `external_customer_id` the session was created with — YOUR user id. */
  external_customer_id?: string | null
  /** The product the buyer selected. */
  product_id?: string | null
  /** The price the buyer selected. */
  product_price_id?: string | null
  /** The subscription the checkout created, or `null` for a one-time purchase. */
  subscription_id?: string | null
  /** Metadata the session was created with. */
  metadata?: PolarMetadata
}

/**
 * A Polar order, as returned by `GET /v1/orders/` and carried as `data` on
 * every `order.*` webhook.
 *
 * @see https://polar.sh/docs/api-reference/current/orders/get-order
 */
export interface PolarOrder {
  /** Polar's order id (a UUID). */
  id: string
  /** `draft`, `pending`, `paid`, `refunded`, `partially_refunded` or `void`. */
  status: string
  /** Polar's id for the customer who placed the order. */
  customer_id: string
  /** The product bought, or `null`. */
  product_id?: string | null
  /** The subscription the order bills, or `null` for a one-time purchase. */
  subscription_id?: string | null
  /** The checkout session that created the order, or `null`. */
  checkout_id?: string | null
  /** Why the order exists: `purchase`, `subscription_create`, `subscription_cycle`, … */
  billing_reason?: string
}

/**
 * A Polar customer session, as returned by `POST /v1/customer-sessions/`.
 *
 * @see https://polar.sh/docs/api-reference/current/customer-sessions/create-customer-session
 */
export interface PolarCustomerSession {
  /** Polar's customer session id (a UUID). */
  id: string
  /** A pre-authenticated link to the customer's Polar Customer Portal. */
  customer_portal_url: string
  /** The customer the session belongs to. */
  customer_id?: string
  /** ISO 8601 time the session (and the link) stops working. */
  expires_at?: string
}

/**
 * How Polar bills the difference when a subscription changes mid-period:
 * `invoice` charges it now, `prorate` adds it to the next invoice,
 * `next_period` schedules the change for the next cycle and `reset` charges the
 * full amount and restarts the cycle.
 *
 * @see https://polar.sh/docs/features/subscriptions/proration
 */
export type PolarProrationBehavior = 'invoice' | 'prorate' | 'next_period' | 'reset'

/**
 * A body accepted by `PATCH /v1/subscriptions/{id}`. Polar accepts exactly ONE
 * of these shapes per request — a plan change and a seat change are two
 * requests.
 *
 * @see https://polar.sh/docs/api-reference/current/subscriptions/update-subscription
 */
export type PolarSubscriptionUpdate =
  | {
      /** The recurring product to move the subscription to. */
      product_id: string
      /** How to bill the difference; Polar uses the organization default when omitted. */
      proration_behavior?: PolarProrationBehavior
    }
  | {
      /** The new seat count of a seat-based subscription. */
      seats: number
      /** How to bill the difference; Polar uses the organization default when omitted. */
      proration_behavior?: PolarProrationBehavior
    }
  | {
      /** The new quantity of a unit-based subscription. */
      units: number
      /** How to bill the difference; Polar uses the organization default when omitted. */
      proration_behavior?: PolarProrationBehavior
    }
  | {
      /** `true` ends the subscription at `current_period_end`; `false` undoes that. */
      cancel_at_period_end: boolean
    }
  | {
      /** Ends the subscription immediately. Cannot be undone. */
      revoke: true
    }

/**
 * Options for creating a Polar checkout session.
 */
export interface PolarCheckoutOptions {
  /** The Polar product id the buyer is purchasing. */
  productId: string
  /**
   * Where Polar sends the buyer after paying. `{CHECKOUT_ID}` anywhere in the
   * URL is replaced with the session id.
   */
  successUrl: string
  /** Adds a back button to the checkout page that returns to this URL. */
  returnUrl?: string
  /**
   * The buyer's id in YOUR system. Polar links the purchase to the customer
   * with this external id, creating one when none exists.
   */
  externalCustomerId?: string
  /** Metadata copied onto the order and subscription the checkout creates. */
  metadata?: PolarMetadata
  /** Seats to preset, on a seat-based price. */
  seats?: number
  /** Units to preset, on a unit-based price. */
  units?: number
}

/**
 * Options for creating a Polar customer session. Exactly one of `customerId`
 * and `externalCustomerId` identifies the customer.
 */
export interface PolarCustomerSessionOptions {
  /** Polar's id for the customer. */
  customerId?: string
  /** The customer's id in YOUR system. Used only when `customerId` is absent. */
  externalCustomerId?: string
  /** Adds a back button to the Customer Portal that returns to this URL. */
  returnUrl?: string
}

/**
 * One entry of the `detail` array of a Polar `422` validation error.
 */
export interface PolarValidationIssue {
  /** Path to the offending field, e.g. `['body', 'products']`. */
  loc?: (string | number)[]
  /** What is wrong with the field. */
  msg?: string
  /** Polar's machine-readable issue type. */
  type?: string
}

/**
 * The JSON body of a non-2xx Polar response.
 *
 * Most errors are `{ error, detail }` with a string `detail`; a `422` carries
 * an array of {@link PolarValidationIssue} in `detail` and no `error`.
 */
export interface PolarErrorBody {
  /** Polar's machine-readable error name, e.g. `ResourceNotFound` or `Unauthorized`. */
  error?: string
  /** A human-readable message, or the list of validation issues. */
  detail?: string | PolarValidationIssue[]
}

/**
 * The JSON body Polar `POST`s to a webhook endpoint in the Raw format.
 *
 * @see https://polar.sh/docs/integrate/webhooks/events
 */
export interface PolarWebhookPayload {
  /** The event type, e.g. `subscription.updated` or `order.refunded`. */
  type: string
  /** ISO 8601 time the event happened. */
  timestamp?: string
  /** The API version the endpoint is pinned to, e.g. `2026-10`. */
  api_version?: string
  /** The object the event is about — a subscription, an order, a checkout, … */
  data?: unknown
}
