/**
 * CSV import/export provider configuration types.
 *
 * @module
 */

/**
 * Configuration options for the CSV import/export provider.
 */
export interface CsvProviderOptions {
  /** CSV field delimiter character. Defaults to `','`. */
  delimiter?: string

  /** Maximum number of rows to process per batch during import. Defaults to `1000`. */
  defaultBatchSize?: number

  /** Maximum number of rows to export in a single query. Defaults to `50000`. */
  maxExportRows?: number

  /**
   * The largest import read into memory, in bytes. A larger one is refused as
   * soon as it crosses the limit, before it is held whole. Defaults to
   * `52428800` (50 MiB).
   */
  maxImportBytes?: number

  /**
   * The most data rows an import may hold, the header not counted. A longer
   * one is refused while it is read, since short rows cost the parser far more
   * memory than their bytes. Defaults to `250000`.
   */
  maxImportRows?: number
}
