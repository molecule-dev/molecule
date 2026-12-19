# @molecule/app-footer-angular

## 1.4.0

### Minor Changes

- Export standalone `LegalModal` with in-place same-site legal document link switching and scroll reset.

## 1.3.0

### Minor Changes

- Add `variant="inline"`, optional `aboutHref`, `legalMode: 'modal' | 'route' | 'none'` with external URL support, `showLanguage="auto"`, and `version` overrides to `AppFooter`.

## 1.2.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 1.1.2

### Patch Changes

- Accepts the next major version of the framework binding.

## 1.1.1

### Patch Changes

- Wrappers, empty states and slots that depend on projected content now update in the same render pass as that content.

## 1.1.0

### Minor Changes

- Add `@molecule/app-footer-vue`, `@molecule/app-footer-solid`, `@molecule/app-footer-svelte` and `@molecule/app-footer-angular`: the app-shell footer (About link, Privacy/Terms modals, language picker, version) for Vue, Solid, Svelte and Angular, matching `@molecule/app-footer-react`.
