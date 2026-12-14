# @molecule/api-resource-status-page

## 1.0.14

### Patch Changes

- Harden HTML sanitization budgets, IPv6/pinned-IP SSRF guards, email validation performance, public status-page field redaction, SSR DOMPurify fail-closed behavior, and default production sourcemap output.

## 1.0.13

### Patch Changes

- Harden API resource schema, query, date, and numeric bounds validation across 17 resource packages, wrap event-type availability rule replacement in a transaction, and register optional Mailgun and Stripe Connect webhook signing secrets.

## 1.0.12

### Patch Changes

- Fix request validation, error handling, provider compatibility, and peer dependency ranges across API packages.

## 1.0.11

### Patch Changes

- Decouple optional peer dependencies across API resources and app packages, add the database migrator bond slot, enforce SQLite pragmas on migration connections, improve CORS origin normalization, and update ConfirmButton accessible labels across armed and pending states.

## 1.0.10

### Patch Changes

- Remove redundant keys and indexes from resource setup SQL and index articles by author and descending update time.

## 1.0.9

### Patch Changes

- Every error and label these packages show has one English text that matches its locale bond and is translated in every supported language; values are passed as {{placeholders}} instead of being written into the English.

## 1.0.8

### Patch Changes

- Rejections that were discarded silently are now logged, or kept as commented no-ops where ignoring them is correct.

## 1.0.7

### Patch Changes

- Preserve authored TypeScript declarations in generated API documentation.

## 1.0.5

### Patch Changes

- 6e60d60: - `@molecule/api-resource-api-key`: the setup SQL now ships at `src/__setup__/api_keys.sql`, the path its README states.
  - `@molecule/api-resource-article`: the README names `src/__setup__/` as the directory its four setup SQL files ship in.
  - `@molecule/api-resource-device`: the setup SQL now ships at `src/__setup__/devices.sql`, the path its README states.
  - `@molecule/api-resource-firmware`: the README names `src/__setup__/firmware.sql` as the setup SQL path.
  - `@molecule/api-resource-journal-entry`: the README names `src/__setup__/journal_entries.sql` as the setup SQL path.
  - `@molecule/api-resource-payment`: the setup SQL now ships at `src/__setup__/payments.sql`, the path its README states.
  - `@molecule/api-resource-status-page`: the setup SQL now ships under `src/__setup__/`, the path its README states.
  - `@molecule/api-resource-user`: the setup SQL now ships at `src/__setup__/users.sql` and `src/__setup__/usersSecrets.sql`, the paths its README states.

## 1.0.4

### Patch Changes

- 5264569: The package reference now states that `handlers.*` return `{ statusCode, headers?, body }` and never write to `res`, with the three lines that apply a result when a handler is called directly.

## 1.0.3

### Patch Changes

- 733afff: The package reference now names all four tables it owns and the column that joins them: `checks`, `incidents` and `uptimeWindows` each carry a `serviceId` naming a `services.id`.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/api-bond@1.0.1
  - @molecule/api-database@1.0.1
  - @molecule/api-i18n@1.0.1
  - @molecule/api-locales-status-page@1.0.1
  - @molecule/api-monitoring@1.0.1
  - @molecule/api-notifications@1.0.1
  - @molecule/api-permissions@1.0.1
  - @molecule/api-resource@1.0.1
  - @molecule/api-scheduler@1.0.1
