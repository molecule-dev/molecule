/**
 * Azure Blob Storage uploads secret definitions — self-registered at import time so the
 * runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the Azure Blob Storage uploads bond. */
export const uploadsAzureBlobSecretDefinitions: SecretDefinition[] = [
  {
    key: 'AZURE_STORAGE_ACCOUNT_NAME',
    description:
      'Azure storage account name — Azure portal → Storage accounts → your account; the name is in the account URL (https://<name>.blob.core.windows.net). Not needed when AZURE_STORAGE_CONNECTION_STRING is set.',
    helpUrl: 'https://portal.azure.com/#browse/Microsoft.Storage%2FStorageAccounts',
    required: true,
    example: 'myappuploads',
  },
  {
    key: 'AZURE_STORAGE_ACCOUNT_KEY',
    description:
      'Azure storage account key — Azure portal → your storage account → Security + networking → Access keys → key1 → Show → Key. Not needed when AZURE_STORAGE_CONNECTION_STRING is set.',
    helpUrl: 'https://portal.azure.com/#browse/Microsoft.Storage%2FStorageAccounts',
    required: true,
  },
  {
    key: 'AZURE_STORAGE_CONTAINER',
    description:
      'Azure Blob container name — Azure portal → your storage account → Data storage → Containers → + Container (keep the access level Private). 3-63 lowercase letters, digits and hyphens.',
    helpUrl: 'https://portal.azure.com/#browse/Microsoft.Storage%2FStorageAccounts',
    required: true,
    example: 'uploads',
  },
  {
    key: 'AZURE_STORAGE_CONNECTION_STRING',
    description:
      'Azure storage connection string — Optional. Azure portal → your storage account → Security + networking → Access keys → key1 → Connection string; replaces AZURE_STORAGE_ACCOUNT_NAME and AZURE_STORAGE_ACCOUNT_KEY. It must contain AccountName and AccountKey (a SAS-only connection string cannot sign requests).',
    helpUrl: 'https://portal.azure.com/#browse/Microsoft.Storage%2FStorageAccounts',
    required: false,
    example:
      'DefaultEndpointsProtocol=https;AccountName=myappuploads;AccountKey=...;EndpointSuffix=core.windows.net',
  },
  {
    key: 'AZURE_STORAGE_BASE_URL',
    description:
      'Azure Blob endpoint override — Optional. The blob service endpoint for Azurite or a custom domain (Azurite: http://127.0.0.1:10000/devstoreaccount1); leave empty for https://<account>.blob.core.windows.net.',
    required: false,
    example: 'http://127.0.0.1:10000/devstoreaccount1',
  },
]

registerSecrets(uploadsAzureBlobSecretDefinitions)
