/**
 * Type definitions for the Paddle payment provider.
 *
 * The Paddle wire types below describe only the fields this bond reads or
 * writes, and every field is optional: a webhook payload or an API response is
 * data from the network, so each read has to cope with a missing value.
 *
 * @see https://developer.paddle.com/api-reference/overview
 *
 * @module
 */

export type {
  NormalizedSubscription,
  PaymentProvider,
  PaymentRecordService,
  SubscriptionStatus,
  SubscriptionUpdateResult,
  VerifiedSubscription,
  WebhookEvent,
} from '@molecule/api-payments'

/**
 * Which Paddle account the bond talks to. Sandbox and production are separate
 * accounts with separate API hosts, API keys, webhook secrets and catalogues.
 */
export type PaddleEnvironment = 'production' | 'sandbox'

/** The status of a Paddle subscription. */
export type PaddleSubscriptionStatus = 'active' | 'canceled' | 'past_due' | 'paused' | 'trialing'

/**
 * The status of a Paddle transaction. `paid` means the payment succeeded but
 * Paddle has not finished processing it; the subscription exists once the
 * transaction is `completed`.
 */
export type PaddleTransactionStatus =
  'draft' | 'ready' | 'billed' | 'paid' | 'completed' | 'canceled' | 'past_due'

/** What a scheduled change will do to a subscription when it takes effect. */
export type PaddleScheduledChangeAction = 'cancel' | 'pause' | 'resume'

/** How Paddle bills for a change to a subscription's items. */
export type PaddleProrationBillingMode =
  | 'prorated_immediately'
  | 'prorated_next_billing_period'
  | 'full_immediately'
  | 'full_next_billing_period'
  | 'do_not_bill'

/** When a cancellation takes effect. */
export type PaddleEffectiveFrom = 'next_billing_period' | 'immediately'

/** A start/end pair of RFC 3339 timestamps. */
export interface PaddleTimePeriod {
  /** RFC 3339 timestamp the period starts at. */
  starts_at?: string
  /** RFC 3339 timestamp the period ends at. */
  ends_at?: string
}

/** How often a recurring price bills. */
export interface PaddleBillingCycle {
  /** The unit of time: `day`, `week`, `month` or `year`. */
  interval?: string
  /** How many intervals make one billing period. */
  frequency?: number
}

/** A Paddle price (`pri_…`) — what a customer is charged for a product. */
export interface PaddlePrice {
  /** The price id (`pri_…`). This is the identifier checkout and plan changes use. */
  id?: string
  /** The id of the product (`pro_…`) this price belongs to. */
  product_id?: string
  /** The billing cycle; `null` for a one-time price. */
  billing_cycle?: PaddleBillingCycle | null
}

/** A change Paddle will apply to a subscription at a later time. */
export interface PaddleScheduledChange {
  /** What the change does. */
  action?: PaddleScheduledChangeAction
  /** RFC 3339 timestamp the change takes effect at. */
  effective_at?: string
  /** RFC 3339 timestamp a paused subscription resumes at, when set. */
  resume_at?: string | null
}

/** One line of a subscription. */
export interface PaddleSubscriptionItem {
  /** The item status: `active`, `inactive` or `trialing`. */
  status?: string
  /** How many units of the price are billed. */
  quantity?: number
  /** Whether the item recurs. */
  recurring?: boolean
  /** RFC 3339 timestamp the item is next billed at. */
  next_billed_at?: string | null
  /** RFC 3339 timestamp the item was last billed at. */
  previously_billed_at?: string | null
  /** The trial period, when the item is in trial. */
  trial_dates?: PaddleTimePeriod | null
  /** The price the item bills. */
  price?: PaddlePrice
}

/** Links Paddle generates for a customer to manage one subscription. */
export interface PaddleManagementUrls {
  /** Link to update the payment method; `null` for manually-collected subscriptions. */
  update_payment_method?: string | null
  /** Link to cancel the subscription. */
  cancel?: string
}

/**
 * A Paddle subscription (`sub_…`), as returned by the API and as carried in
 * the `data` of a `subscription.*` webhook.
 */
export interface PaddleSubscription {
  /** The subscription id (`sub_…`). */
  id?: string
  /** The subscription status. */
  status?: PaddleSubscriptionStatus
  /** The id of the customer (`ctm_…`) who owns the subscription. */
  customer_id?: string
  /** RFC 3339 timestamp of the next renewal; `null` when paused or canceled. */
  next_billed_at?: string | null
  /** RFC 3339 timestamp the subscription was paused at, when paused. */
  paused_at?: string | null
  /** RFC 3339 timestamp the subscription was canceled at, when canceled. */
  canceled_at?: string | null
  /** `automatic` (card on file) or `manual` (invoices). */
  collection_mode?: string
  /** The period the customer has paid for; `null` when paused or canceled. */
  current_billing_period?: PaddleTimePeriod | null
  /** A pending cancel, pause or resume; `null` when there is none. */
  scheduled_change?: PaddleScheduledChange | null
  /** Customer-facing management links. */
  management_urls?: PaddleManagementUrls | null
  /** The subscription's items. */
  items?: PaddleSubscriptionItem[]
  /** Your own key/value data. Copied from the transaction that created the subscription. */
  custom_data?: Record<string, unknown> | null
}

/** One line of a transaction. */
export interface PaddleTransactionItem {
  /** How many units of the price are billed. */
  quantity?: number
  /** The price the item bills. */
  price?: PaddlePrice
}

/** Checkout details of a transaction. */
export interface PaddleTransactionCheckout {
  /**
   * The link that opens Paddle Checkout for this transaction: your default
   * payment link with `?_ptxn=<transaction id>` appended.
   */
  url?: string | null
}

/** A Paddle transaction (`txn_…`). */
export interface PaddleTransaction {
  /** The transaction id (`txn_…`). */
  id?: string
  /** The transaction status. */
  status?: PaddleTransactionStatus
  /** The id of the customer (`ctm_…`), once one is attached. */
  customer_id?: string | null
  /** The id of the subscription (`sub_…`) this transaction created or renewed, once it exists. */
  subscription_id?: string | null
  /** Why the transaction exists, e.g. `web`, `api`, `subscription_recurring`. */
  origin?: string
  /** The transaction's items. */
  items?: PaddleTransactionItem[]
  /** Your own key/value data. Paddle copies it to the subscription the transaction creates. */
  custom_data?: Record<string, unknown> | null
  /** Checkout details. */
  checkout?: PaddleTransactionCheckout | null
}

/** Links of a customer portal session for one subscription. */
export interface PaddlePortalSubscriptionUrls {
  /** The subscription id (`sub_…`). */
  id?: string
  /** Deep link to cancel the subscription. */
  cancel_subscription?: string
  /** Deep link to update the subscription's payment method. */
  update_subscription_payment_method?: string
}

/** The links of a customer portal session. */
export interface PaddlePortalSessionUrls {
  /** Links that are not specific to one subscription. */
  general?: {
    /** Link to the portal's overview page. */
    overview?: string
  }
  /** Deep links for the subscriptions the session was created with. */
  subscriptions?: PaddlePortalSubscriptionUrls[]
}

/** A Paddle customer portal session (`cpls_…`). */
export interface PaddlePortalSession {
  /** The session id (`cpls_…`). */
  id?: string
  /** The id of the customer (`ctm_…`) the session signs in. */
  customer_id?: string
  /** The authenticated links. */
  urls?: PaddlePortalSessionUrls
  /** RFC 3339 timestamp the session was created at. */
  created_at?: string
}

/** One field-level problem in a Paddle validation error. */
export interface PaddleErrorDetail {
  /** The request field the problem is about. */
  field?: string
  /** What is wrong with it. */
  message?: string
}

/** The `error` object of a non-2xx Paddle response. */
export interface PaddleErrorBody {
  /** `request_error` (the request was wrong) or `api_error` (Paddle failed). */
  type?: string
  /** Paddle's machine-readable error code, e.g. `subscription_locked_pending_changes`. */
  code?: string
  /** A sentence describing the error. */
  detail?: string
  /** Link to the error in Paddle's documentation. */
  documentation_url?: string
  /** Field-level problems, on validation errors. */
  errors?: PaddleErrorDetail[]
  /** The request id from the response `meta`; quote it to Paddle support. */
  request_id?: string
}

/** The body of a Paddle webhook (a notification). */
export interface PaddleWebhookBody {
  /** The id of the event (`evt_…`). */
  event_id?: string
  /** The event type, e.g. `subscription.updated`. */
  event_type?: string
  /** RFC 3339 timestamp the event happened at. */
  occurred_at?: string
  /** The id of this delivery (`ntf_…`). */
  notification_id?: string
  /**
   * The entity the event is about, as it was when the event happened — a
   * {@link PaddleSubscription} for `subscription.*` events.
   */
  data?: unknown
}

/** One item of a subscription update or a new transaction. */
export interface PaddleItemRequest {
  /** The price id (`pri_…`) to bill. */
  price_id: string
  /** How many units to bill. */
  quantity: number
}

/** The body of `PATCH /subscriptions/{id}` for a change of items. */
export interface PaddleSubscriptionUpdateRequest {
  /**
   * The COMPLETE list of items the subscription should have afterwards. Paddle
   * removes every existing item that is not in this list.
   */
  items: PaddleItemRequest[]
  /** How to bill for the change. Paddle requires it whenever `items` change. */
  proration_billing_mode: PaddleProrationBillingMode
  /**
   * What to do when the payment for the change fails: `prevent_change` (the
   * default) leaves the subscription as it was, `apply_change` applies it anyway.
   */
  on_payment_failure?: 'prevent_change' | 'apply_change'
}

/** The body of `POST /transactions`. */
export interface PaddleTransactionCreateRequest {
  /** The items to bill. */
  items: PaddleItemRequest[]
  /** An existing customer (`ctm_…`) to bill; omit it and checkout collects one. */
  customer_id?: string
  /** Your own key/value data; copied to the subscription the transaction creates. */
  custom_data?: Record<string, unknown>
}

/** Options for a single Paddle API request. */
export interface PaddleRequestOptions {
  /** How long to wait for Paddle before giving up, in milliseconds. */
  timeoutMs?: number
}
