# @molecule/app-header-svelte

## 1.4.1

### Patch Changes

- Default the AppHeader navigation link list to a horizontal flex row while preserving custom listClassName classes.

## 1.4.0

### Minor Changes

- Add `innerClassName` option to `AppHeader` for customizing the inner container width and spacing.

## 1.3.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 1.2.5

### Patch Changes

- Allow `undefined` entries in `AppHeaderNavigation.links` so conditional literal-key object spreads compile without type errors.

## 1.2.4

### Patch Changes

- Accepts the next major version of the framework binding.

## 1.2.3

### Patch Changes

- A node prop that renders nothing, such as an empty string or an empty list, leaves out the element around it, as the React component does.

## 1.2.2

### Patch Changes

- Snippets render with `{@render x?.()}`, so a component whose node prop the consumer stops passing renders nothing instead of throwing.

## 1.2.1

### Patch Changes

- Type the theme and i18n services from the binding's accessors, now that `@molecule/app-svelte` gives `ThemeProvider` and `I18nProvider` to its provider components.

## 1.2.0

### Minor Changes

- Add the `navigation` prop: a named navigation landmark with one router link per destination, taking the link props `@molecule/app-header-react` takes.

## 1.1.0

### Minor Changes

- Add `@molecule/app-header-vue`, `@molecule/app-header-solid`, `@molecule/app-header-svelte` and `@molecule/app-header-angular`: the app-shell header (branded logo and app name, slotted actions) for Vue, Solid, Svelte and Angular, matching `@molecule/app-header-react`.
