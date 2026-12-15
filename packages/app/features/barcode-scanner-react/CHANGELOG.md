# @molecule/app-feature-barcode-scanner-react

## 5.1.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 5.0.2

### Patch Changes

- Accepts the next major version of the framework binding.

## 5.0.1

### Patch Changes

- Uses the ZXing library types for the fallback barcode scanner and its format hints.

## 5.0.0

### Major Changes

- BarcodeScanner takes the BarcodeDetector constructor and the zxing loader as props; the __set…Override test hooks are removed.

## 4.0.0

### Patch Changes

- Updated dependencies
  - @molecule/app-react@4.0.0

## 3.0.0

### Patch Changes

- Updated dependencies
  - @molecule/app-react@3.0.0

## 2.0.0

### Patch Changes

- @molecule/app-react@2.0.0

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/app-react@1.0.1
  - @molecule/app-ui@1.0.1
