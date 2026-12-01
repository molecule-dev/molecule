/**
 * Molecule managed-vault secrets provider types.
 *
 * @module
 */

/**
 * Options for the molecule managed-vault secrets provider.
 */
export interface MoleculeSecretsProviderOptions {
  /**
   * Per-app bootstrap token.
   * Falls back to the `MOLECULE_VAULT_TOKEN` env var.
   */
  token?: string

  /**
   * App identifier the vault scopes secrets to.
   * Falls back to the `MOLECULE_APP_ID` env var.
   */
  appId?: string

  /**
   * Vault base URL.
   * Falls back to the `MOLECULE_VAULT_URL` env var, then
   * `https://api.molecule.dev/v1/vault`.
   */
  vaultUrl?: string

  /**
   * Cache TTL in milliseconds.
   * @default 60000 (1 minute)
   */
  cacheTtl?: number

  /**
   * On a transient failure, serve cached values before falling back to
   * `process.env`. When `false`, fall back to `process.env` immediately.
   * A vault access denial disables both fallbacks until the vault authorizes a request.
   * @default true
   */
  staleWhileError?: boolean
}
