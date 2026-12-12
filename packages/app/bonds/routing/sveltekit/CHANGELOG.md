# @molecule/app-routing-sveltekit

## 3.0.2

### Patch Changes

- Guard browser-only OAuth callback detection, global router bonding, and HTTP 401 redirect registration during SvelteKit SSR.

## 3.0.1

### Patch Changes

- Accepts the next major version of the framework binding.

## 3.0.0

### Major Changes

- `MoleculeRouterProvider` gives `@molecule/app-svelte` its router, and `createSvelteKitNavigation` now takes kit's `navigating` in place of `afterNavigate` and tells the router about a navigation before the new page renders.

## 2.1.0

### Minor Changes

- Send signed-out visitors to the configured sign-in page when an unauthenticated GET returns 401, through `@molecule/app-routing`'s shared rule.
- Adds `MoleculeRouterProvider`, `useMoleculeRouter`, `useMoleculeNavigate`, `useMoleculeQuery`, `useIsActive`, `useListRoute`, `useConsumedSearchParam` and `ListRouteNav`, matching the React Router bond.

## 2.0.0

### Major Changes

- Support SvelteKit 3: `createSvelteKitNavigation` takes kit's `$app/state` `page` and a `rootHref` (`resolve('/')` from `$app/paths`) in place of `$app/stores` and `replaceState`.
