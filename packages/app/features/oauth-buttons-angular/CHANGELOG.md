# @molecule/app-oauth-buttons-angular

## 1.5.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 1.4.0

### Minor Changes

- Use up to 4 columns for icon-only OAuth button grids (including horizontal overflow past 4 providers), keep 2 columns when `showLabels` is enabled, and add an optional `columns` prop to override the column cap.

## 1.3.0

### Minor Changes

- Add Slack OAuth provider support, logo, brand styling, and translations.

## 1.2.2

### Patch Changes

- Accepts the next major version of the framework binding.

## 1.2.1

### Patch Changes

- The buttons leave no empty element behind once they are removed while hidden.

## 1.2.0

### Minor Changes

- A provider without a built-in label now renders through one fallback translation key that passes the provider name as a placeholder, instead of a translation key built at runtime. The locale bond adds that key in every language.

## 1.1.0

### Minor Changes

- Add `@molecule/app-oauth-buttons-vue`, `@molecule/app-oauth-buttons-solid`, `@molecule/app-oauth-buttons-svelte` and `@molecule/app-oauth-buttons-angular`: the config-driven OAuth provider button row for Vue, Solid, Svelte and Angular, matching `@molecule/app-oauth-buttons-react`.
