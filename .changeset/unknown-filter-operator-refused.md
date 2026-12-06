---
'@molecule/api-ai-vector-store-pgvector': patch
'@molecule/api-ai-vector-store-memory': patch
'@molecule/api-reporting-database': patch
---

A filter whose operator is not known is refused. It used to add no condition, which widened the search or the report to rows the filter was meant to keep out.
