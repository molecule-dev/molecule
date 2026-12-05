---
'@molecule/api-ai-tools': patch
'@molecule/api-bonds-default-express': minor
'@molecule/api-database': minor
'@molecule/api-database-mysql': minor
'@molecule/api-database-sqlite': patch
'@molecule/api-middleware-cors-express': patch
'@molecule/api-middleware-validation': patch
'@molecule/api-password': patch
'@molecule/api-process-lifecycle-express': patch
'@molecule/api-resource': patch
'@molecule/api-resource-api-key': patch
'@molecule/api-resource-comment': patch
'@molecule/api-resource-device': patch
'@molecule/api-resource-firmware': patch
'@molecule/api-resource-journal-entry': patch
'@molecule/api-resource-message': patch
'@molecule/api-resource-notification': patch
'@molecule/api-resource-payment': patch
'@molecule/api-resource-readings': patch
'@molecule/api-resource-status-page': patch
'@molecule/api-resource-user': patch
'@molecule/api-resource-version-history': patch
'@molecule/api-resource-wiki-page': patch
'@molecule/api-trash': patch
'@molecule/app-bonds-default': patch
'@molecule/app-bonds-default-react': patch
'@molecule/app-e2e': patch
'@molecule/app-e2e-fixtures-default': patch
'@molecule/app-platform': patch
'@molecule/app-ui': patch
'@molecule/app-ui-angular': patch
'@molecule/app-ui-react': patch
'@molecule/app-ui-solid': patch
'@molecule/app-ui-svelte': patch
'@molecule/app-ui-vue': patch
---

Decouple optional peer dependencies across API resources and app packages, add the database migrator bond slot, enforce SQLite pragmas on migration connections, improve CORS origin normalization, and update ConfirmButton accessible labels across armed and pending states.
