# @molecule/app-query-tanstack

## 1.2.1

### Patch Changes

- Add boolean `isLoading` across query clients and framework hooks, unify `VITE_API_URL` and `VITE_API_PROXY_TARGET` API-base/proxy resolution, and keep targeted narrow `read_file` windows bounded.

## 1.2.0

### Minor Changes

- Read `staleTime` and `gcTime`, and report a rejection that is not an `Error` as an `Error` whose `cause` is the rejected value.

## 1.1.1

### Patch Changes

- Requires `@molecule/app-query` 1.3.1 (`normalizeData`) or later, the first release that declares what it uses.

## 1.1.0

### Minor Changes

- Keep resource row lists unique by URL identity when cached mutation responses are inserted again.

## 1.0.5

### Patch Changes

- Rejections that were discarded silently are now logged, or kept as commented no-ops where ignoring them is correct.

## 1.0.4

### Patch Changes

- Keep saved documents successful when an older in-flight read is cancelled.

## 1.0.3

### Patch Changes

- Prevent an older in-flight read from overwriting a newer value written with `set()`.

## 1.0.1

### Patch Changes

- 127c4ee: TanStack Query bond for `@molecule/app-query`.
