---
'@molecule/api-import-export-csv': patch
---

An import is refused past 50 MiB (`maxImportBytes`) or 250,000 rows (`maxImportRows`) instead of being held in memory whole. Both limits can be changed when the provider is created.
