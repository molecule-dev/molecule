# @molecule/app-settings-panel-angular

## 4.6.0

### Minor Changes

- Render settings sections as bordered cards with optional collapsible headers and summaries, stack device rename/revoke actions cleanly, and add breathing room above inline section errors.

## 4.5.1

### Patch Changes

- Use primary styling for Log Out and error styling for Delete account in `LogOutDeleteSection`.

## 4.5.0

### Minor Changes

- Forward optional tier `description` and `features` through `GET /api/billing/tiers` and `PricingTierEntry`, automatically treat paid tiers missing `stripePriceId` as unavailable unless opted in with `unavailable: false`, and add per-state `Tier.actionLabels` without letting generic `actionLabel` replace the disabled Unavailable state.

## 4.4.0

### Minor Changes

- Support paid plan changes, renewals, tier details, and custom-layout modal triggers in `TiersUpgradeSection`, and add recovery-code regeneration plus default password re-authentication on two-factor setup and disable in `AuthSection`.

## 4.3.0

### Minor Changes

- Render local SVG QR codes and tappable `otpauth://` links in `AuthSection`, split enable/disable password requirements, add `minPasswordLength`, `autoSubmitTwoFactorCode`, and inline `noValidate` validation, add per-device accessible labels, row IDs, and pluralized counts to `DevicesSection`, add excluded features, card price/status IDs, unavailable current non-auto-renewing states, and transient `doneLabel` feedback to `TiersUpgradeSection`, and support `dataMolId` across all settings sections.

### Patch Changes

- Submit 2FA password changes to `PATCH /api/users/:id/password` when `onChangePassword` is omitted.

## 4.2.0

### Minor Changes

- Add extensible hooks, confirmation/re-auth flows, device rename, push toggle overrides, and composable inline/custom tier cards across all settings-panel web framework packages.

## 4.1.2

### Patch Changes

- Match SettingsSection spacing with built-in sections and add optional headingId for aria-labelledby.

## 4.1.1

### Patch Changes

- Pass field labels directly to `Input` controls so settings forms use default top-left inside labels.

## 4.1.0

### Minor Changes

- Add composable `SettingsSection`, `children` and `className` support across all settings sections, and account/auth/logout lifecycle customization hooks

## 4.0.1

### Patch Changes

- Hide signed-out user-menu and settings controls, skip auth-modal interception when signed in or on auth routes, handle two-factor login challenges in-modal, add `as`/`wordmarkAs` heading controls and blank-tagline omission to `AuthBrandHeader`, add `inputMode` to `InputElementProps`, and avoid narrow-viewport overflow in `authFormWrapper`.

## 4.0.0

### Major Changes

- Move `NotificationsSection` and push-toggle helpers to the `./notifications` subpath export and mark `@molecule/app-push` as an optional peer dependency so apps using the settings panel without web push do not require `@molecule/app-push`.

## 3.0.5

### Patch Changes

- Keep `aria-invalid="false"` on valid email inputs in `AccountSection` to match the UI kit.

## 3.0.4

### Patch Changes

- Accepts the next major version of the framework binding.

## 3.0.3

### Patch Changes

- Uses the dedicated feature imports from the framework binding.

## 3.0.2

### Patch Changes

- Requires `@molecule/app-auth` 3.4.0 (`oauthServer`) or later, the first release that declares what it uses.

## 3.0.1

### Patch Changes

- `BillingSection` with no `plan` shows the translated `settings.billing.freePlan` instead of an English "Free".

## 3.0.0

### Major Changes

- `BillingSection` requires `upgradeTo`, the page its Upgrade button opens, instead of defaulting to `/settings`; without one it shows no Upgrade button.

### Minor Changes

- `TiersUpgradeSection` offers Upgrade only when a price is for sale, reads the plan and `isFree` from the billing status (reloading it after a cancel), and shows a failed cancel in the section.

## 2.1.0

### Minor Changes

- `AuthSection` takes a `twoFactor` option (default `true`); set it to `false` to hide two-factor settings when the API has no two-factor provider.

## 2.0.2

### Patch Changes

- Their providers and sections render with no host element of their own and find their context through the rendered tree.
- Wrappers, empty states and slots that depend on projected content now update in the same render pass as that content.

## 2.0.1

### Patch Changes

- Requires a framework binding version that refuses a routing bond too old to give it a router.

## 2.0.0

### Major Changes

- Every framework exports `AccountValues`, `Tier`, `TierPrice`, `TwoFactorSetup`, `SettingsContainerProps` and `DevicesSectionProps`; the Angular package no longer exports `provideSettingsPanelContext`, which only its own container uses.

## 1.1.1

### Patch Changes

- Require the `@molecule/app-ui` version that has the ClassMap members these components use.

## 1.1.0

### Minor Changes

- Add `@molecule/app-settings-panel-vue`, `@molecule/app-settings-panel-solid`, `@molecule/app-settings-panel-svelte` and `@molecule/app-settings-panel-angular`: the composable settings panel and its section components for Vue, Solid, Svelte and Angular, matching `@molecule/app-settings-panel-react`.
