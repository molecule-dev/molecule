/**
 * Configuration types for the Klaviyo email-marketing provider.
 *
 * @module
 */

/** Options for `createProvider()`. */
export interface KlaviyoEmailMarketingOptions {
  /**
   * The custom profile property that holds a profile's tags as a list of
   * strings. Klaviyo profiles have no tags of their own; segment on this
   * property instead ("Properties about someone → tags contains customer").
   * Default `'tags'`.
   */
  tagsProperty?: string
}
