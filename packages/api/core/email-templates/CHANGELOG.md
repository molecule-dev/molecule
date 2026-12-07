# @molecule/api-email-templates

## 1.0.5

### Patch Changes

- Escape every variable in the html body, so a name or a note that a person typed shows as text and never as markup inside the app's email. A value used as a link must be a web address, or the link goes nowhere.

## 1.0.4

### Patch Changes

- Every error and label these packages show has one English text that matches its locale bond and is translated in every supported language; values are passed as {{placeholders}} instead of being written into the English.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/api-emails@1.0.1
  - @molecule/api-i18n@1.0.1
