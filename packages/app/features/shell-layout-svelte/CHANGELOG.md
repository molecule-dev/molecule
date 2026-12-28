# @molecule/app-shell-layout-svelte

## 1.2.0

### Minor Changes

- Pass clicked submitter data and metadata to Form and FormArea handlers, fix Pagination navigation on empty pages past totalPages, forward FormField ARIA attributes in TagInput across all frameworks, add containerClassName to AppShellLayout across all frameworks, and expand UI styling and composition docs.

## 1.1.2

### Patch Changes

- Accepts the next major version of the framework binding.

## 1.1.1

### Patch Changes

- Snippets render with `{@render x?.()}`, so a component whose node prop the consumer stops passing renders nothing instead of throwing.

## 1.1.0

### Minor Changes

- Add `@molecule/app-shell-layout-vue`, `@molecule/app-shell-layout-solid`, `@molecule/app-shell-layout-svelte` and `@molecule/app-shell-layout-angular`: the app shell layout (header slot, main content, footer slot) for Vue, Solid, Svelte and Angular, matching `@molecule/app-shell-layout-react`.
