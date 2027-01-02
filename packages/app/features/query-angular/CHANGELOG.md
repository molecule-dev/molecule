# @molecule/app-query-angular

## 1.7.1

### Patch Changes

- Clarify first-read query resource projections and Vite dev/preview port configuration contracts.

## 1.7.0

### Minor Changes

- Export `QueryContentErrorRetry`, support optional retry callbacks in `QueryContent`, and document portable error-retry handling.

## 1.6.1

### Patch Changes

- Add boolean `isLoading` across query clients and framework hooks, unify `VITE_API_URL` and `VITE_API_PROXY_TARGET` API-base/proxy resolution, and keep targeted narrow `read_file` windows bounded.

## 1.6.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 1.5.1

### Patch Changes

- Route HTTP 404 query errors to QueryContent's missing template when provided.

## 1.5.0

### Minor Changes

- Add `enabled?: boolean` to `QueryOptions` and honor `enabled: false` as idle across all framework `useQuery` bindings.

## 1.4.3

### Patch Changes

- Accepts the next major version of the framework binding.

## 1.4.2

### Patch Changes

- Pass `QueryContent`'s error renderer an `Error`, and type `useQuery`'s `error` as one.

## 1.4.1

### Patch Changes

- Wrappers, empty states and slots that depend on projected content now update in the same render pass as that content.

## 1.4.0

### Minor Changes

- Every query binding exports the same names: React adds `useListQuery` with `ListQueryRoute`, `ListQueryState`, `ListQueryInputs` and `ListQuerySource`, and each binding names what `useQuery` takes (`QueryOptionsInput`) and what `QueryContent` renders and passes (`QueryContentSlots`, `QueryContentContext`, `QueryContentErrorContext`) in its own framework's form.
- Add `recordKey` and `getRecordId` to `QueryContent`, as in `@molecule/app-query-react`: a newly opened record remounts its content, and a record action waits for a nonempty ID.

## 1.3.1

### Patch Changes

- Keep collection status tied to the current view and verify collection requests follow path selections.

## 1.3.0

### Minor Changes

- Render a selected collection's empty state as one branch exclusive with loaded content.

## 1.2.1

### Patch Changes

- Examples translate through the framework binding's `useTranslation()`, so a component re-renders when the locale changes.

## 1.2.0

### Minor Changes

- Add `useListQuery`, which observes the page a URL list route points at from reactive inputs.

## 1.1.0

### Minor Changes

- Add `@molecule/app-query-vue`, `@molecule/app-query-solid` and `@molecule/app-query-angular`: the @molecule/app-query bindings (read a cached document, observe it, prefetch on intent) for Vue, Solid and Angular, matching `@molecule/app-query-react`.
