/**
 * Gift card core interface for molecule.dev.
 *
 * Defines the standard interface for stored-value gift cards: issue a card
 * with a random code, check its balance by code, redeem (spend) from it,
 * refund to it, disable it, and read its ledger. Bond a concrete provider
 * such as `@molecule/api-store-credit-database` with `setProvider()`. Amounts
 * are always positive integer cents, validated with the shared validators
 * exported here (`validateAmountCents`, `normalizeGiftCardCode`).
 *
 * @example
 * ```typescript
 * import {
 *   getGiftCardByCode,
 *   issueGiftCard,
 *   redeemGiftCard,
 *   refundGiftCard,
 *   setProvider,
 * } from '@molecule/api-store-credit'
 * import { provider } from '@molecule/api-store-credit-database'
 *
 * // Bond a provider once at startup.
 * setProvider(provider)
 *
 * // After the purchase of a $25 card is paid: the code is returned ONLY here.
 * const card = await issueGiftCard({ amountCents: 2500, currency: 'USD', recipientEmail })
 * await sendGiftCardEmail(recipientEmail, card.code) // never log or store card.code
 *
 * // Public balance check: answer the same 404 for unknown and malformed codes.
 * const found = await getGiftCardByCode(req.body.code)
 * if (!found) return res.status(404).json({ error: 'Gift card not found.' })
 * res.json({ balanceCents: found.balanceCents, currency: found.currency, status: found.status })
 *
 * // Checkout: spend up to the order total, keyed by the order so a retry never charges twice.
 * const { card: after, transaction } = await redeemGiftCard({
 *   code: req.body.code,
 *   amountCents: Math.min(order.totalCents, found.balanceCents),
 *   currency: order.currency,
 *   referenceId: order.id,
 *   idempotencyKey: `redeem:${order.id}`,
 * })
 * await saveOrderPayment(order.id, { giftCardId: after.id, transactionId: transaction.id })
 *
 * // The order is cancelled: put the money back, keyed by the order again.
 * await refundGiftCard({
 *   cardId: after.id,
 *   amountCents: transaction.amountCents,
 *   referenceId: order.id,
 *   idempotencyKey: `refund:${order.id}`,
 * })
 * ```
 *
 * @remarks
 * - **Amounts are positive integer cents.** `2500` is $25.00. Floats
 *   (`19.99`), zero, negatives, `NaN`, `Infinity` and numeric strings
 *   (`req.body.amount` before `Number()`) throw `invalid_amount`; convert
 *   and round on your side, never pass dollars.
 * - **The plaintext code exists once.** `issue()` returns `code`; every other
 *   read returns only `codeLast4`. Providers store a one-way hash, so a lost
 *   code cannot be recovered (disable the card and issue a new one). Never
 *   log the code, put it in a URL, or save it in your own tables.
 * - **`issue()` mints money.** Call it only after the purchase is paid (in
 *   the payment webhook, once per paid order) or from an admin-only route.
 *   It has no idempotency key because it cannot return the code twice: guard
 *   it with your order's own "card issued" flag.
 * - **Always pass `idempotencyKey` to `redeem()` and `refund()`**, derived
 *   from what the money is for (`redeem:<orderId>`, `refund:<refundId>`).
 *   A retried request with the same key returns the first result (`card` as
 *   it is now, the original `transaction`) and moves no money; the same key
 *   with a different card, amount, reference or operation throws
 *   `idempotency_conflict` (409).
 * - **Pass `currency` to `redeem()`** (the order's currency) so a card in
 *   another currency is refused with `currency_mismatch` instead of being
 *   charged a number of the wrong unit.
 * - **Rate-limit the routes that take a code** (balance check, redeem) per
 *   user and IP. Codes are long and random, but a public endpoint that
 *   answers "found / not found" is still a guessing oracle.
 * - **Scope reads by owner.** `refund`, `disable` and `getTransactions` take
 *   only a card id and act on ANY card: load the order the card paid for and
 *   check it belongs to the signed-in user (or that the route is admin-only)
 *   before you call them.
 * - **Errors are tagged.** Providers throw `GiftCardError` with `code`,
 *   `statusCode` (400 bad input, 404 unknown card, 409 the card cannot take
 *   the change) and `errorKey` (`giftCards.error.<code>`); `respondError()`
 *   from `@molecule/api-resource` passes that status through, or check
 *   `isGiftCardError(error, 'insufficient_balance')` yourself. The message is
 *   safe to show to the user.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './errors.js'
export * from './provider.js'
export * from './types.js'
export * from './validation.js'
