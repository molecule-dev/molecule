# @molecule/app-auth-ui-angular

## 1.4.0

### Minor Changes

- Add composable `AuthPageLayout`, `AuthFormField`, `LoginForm`, `SignupForm`, `ForgotPasswordForm`, and `ResetPasswordForm` components.

## 1.3.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 1.2.3

### Patch Changes

- Accepts the next major version of the framework binding.

## 1.2.2

### Patch Changes

- Lays out the OAuth button group as one column so the gap below its divider is the same on every renderer.

## 1.2.1

### Patch Changes

- The OAuth buttons leave no empty element behind once they are removed while hidden.

## 1.2.0

### Minor Changes

- Export `OAuthButtonsProps`, the same props type `@molecule/app-auth-ui-react` exports.

## 1.1.0

### Minor Changes

- Add `@molecule/app-auth-ui-vue`, `@molecule/app-auth-ui-solid`, `@molecule/app-auth-ui-svelte` and `@molecule/app-auth-ui-angular`: the OAuth button row with the provider callback exchange for Vue, Solid, Svelte and Angular, matching `@molecule/app-auth-ui-react`.
