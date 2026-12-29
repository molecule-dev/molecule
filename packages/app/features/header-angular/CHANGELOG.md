# @molecule/app-header-angular

## 1.4.1

### Patch Changes

- Default the AppHeader navigation link list to a horizontal flex row while preserving custom listClassName classes.

## 1.4.0

### Minor Changes

- Add `innerClassName` option to `AppHeader` for customizing the inner container width and spacing.

## 1.3.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 1.2.3

### Patch Changes

- Allow `undefined` entries in `AppHeaderNavigation.links` so conditional literal-key object spreads compile without type errors.

## 1.2.2

### Patch Changes

- Accepts the next major version of the framework binding.

## 1.2.1

### Patch Changes

- Wrappers, empty states and slots that depend on projected content now update in the same render pass as that content.

## 1.2.0

### Minor Changes

- Add the `navigation` prop: a named navigation landmark with one router link per destination, taking the link props `@molecule/app-header-react` takes.

## 1.1.0

### Minor Changes

- Add `@molecule/app-header-vue`, `@molecule/app-header-solid`, `@molecule/app-header-svelte` and `@molecule/app-header-angular`: the app-shell header (branded logo and app name, slotted actions) for Vue, Solid, Svelte and Angular, matching `@molecule/app-header-react`.
