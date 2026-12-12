---
'@molecule/app-routing-next': patch
---

Accept Next.js 15/16 `useParams()`, `usePathname()`, and `useSearchParams()` return types directly (including `undefined` optional catch-all params, `null` fallback renders, and `URLSearchParams` iterables).
