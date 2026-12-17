/**
 * Errors shared by every email-marketing bond.
 *
 * @module
 */

/**
 * An operation that needs an existing contact (`addTags()`, `sendEvent()`)
 * found no contact with that email. Create the contact first with
 * `upsertContact()`, or pass the tags to `upsertContact()` itself.
 *
 * The message never contains the email address (it is personal data and
 * error messages end up in logs). Deliberately NOT tagged with `statusCode`
 * / `errorKey`: it describes the app's call to the provider, so an API route
 * that lets it escape answers with the generic 500 — catch it where a missing
 * contact is expected.
 */
export class MarketingContactNotFoundError extends Error {
  /** The provider operation that needed the contact (e.g. `'addTags'`). */
  readonly operation: string
  /** The audience / list that was searched, when one was named. */
  readonly listId: string | undefined

  /**
   * Builds the error for an operation that found no contact.
   * @param operation - The provider operation that needed the contact.
   * @param listId - The audience / list that was searched, if one was named.
   */
  constructor(operation: string, listId?: string) {
    super(
      `${operation}: no marketing contact has that email${listId ? ` in list ${listId}` : ''}. ` +
        'Create the contact with upsertContact() first.',
    )
    this.name = 'MarketingContactNotFoundError'
    this.operation = operation
    this.listId = listId
  }
}
