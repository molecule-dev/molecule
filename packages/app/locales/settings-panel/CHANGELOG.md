# @molecule/app-locales-settings-panel

## 1.6.0

### Minor Changes

- Support paid plan changes, renewals, tier details, and custom-layout modal triggers in `TiersUpgradeSection`, and add recovery-code regeneration plus default password re-authentication on two-factor setup and disable in `AuthSection`.

## 1.5.0

### Minor Changes

- Render local SVG QR codes and tappable `otpauth://` links in `AuthSection`, split enable/disable password requirements, add `minPasswordLength`, `autoSubmitTwoFactorCode`, and inline `noValidate` validation, add per-device accessible labels, row IDs, and pluralized counts to `DevicesSection`, add excluded features, card price/status IDs, unavailable current non-auto-renewing states, and transient `doneLabel` feedback to `TiersUpgradeSection`, and support `dataMolId` across all settings sections.

## 1.4.0

### Minor Changes

- Add extensible hooks, confirmation/re-auth flows, device rename, push toggle overrides, and composable inline/custom tier cards across all settings-panel web framework packages.

## 1.3.0

### Minor Changes

- Add composable `SettingsSection`, `children` and `className` support across all settings sections, and account/auth/logout lifecycle customization hooks

## 1.2.0

### Minor Changes

- Each language can be imported on its own, as `<package>/<code>.js`.

## 1.1.0

### Minor Changes

- `BillingSection` with no `plan` shows the translated `settings.billing.freePlan` instead of an English "Free".

## 1.0.6

### Patch Changes

- The two-factor "On" status is translated as a status, not a preposition, in 27 languages.

## 1.0.5

### Patch Changes

- The published package no longer includes its compiled tests.

## 1.0.4

### Patch Changes

- Translate every key into every supported language, keeping the spacing around interpolated values and the code names they mention.

## 1.0.3

### Patch Changes

- f58e283: Ship a lazy per-language `loader.js` entry with every companion locale bond, load companion bonds on demand instead of all at once, precache only the app shell, and let bundlers drop unused UI components.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/app-i18n@1.0.1
