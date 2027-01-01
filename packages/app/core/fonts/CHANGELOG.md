# @molecule/app-fonts

## 1.4.3

### Patch Changes

- Promote behavioral guarantees, error handling, and integration handoff contracts into package documentation.

## 1.4.2

### Patch Changes

- Deduplicate shared preconnect links across multiple font families, remove stale local style tags when switching a role to a system font, and clarify multi-role registration docs.

## 1.4.1

### Patch Changes

- Types the optional bundler environment used to resolve bundled font paths.

## 1.4.0

### Minor Changes

- Add `FontGlyphs` and the `glyphs` and `nativeFiles` fields, so a React Native app can draw an icon font by codepoint.

## 1.3.1

### Patch Changes

- The bundler example imports Ionicons' `.woff2` face.

## 1.3.0

### Minor Changes

- Support optional format and Unicode range descriptors for self-hosted font faces.

## 1.2.1

### Patch Changes

- 30cfbeb: Document the 20 bundled font families — including `source-sans-3` serving the "Source Sans Pro" family — and say to wire a bond instead of npm-installing a webfont package.

## 1.2.0

### Minor Changes

- 2584a32: A local face's `file` may now be a final URL — a root-absolute asset path (`/assets/…`), an `http(s):` URL or a `data:` URL — and `setFont()` uses it as-is instead of resolving it under `<basePath>fonts/`, so a bundler's `?url` import can serve a font without copying files.

## 1.1.0

### Minor Changes

- 5dd8c98: `setFont(font, { basePath })` loads local font faces from `<basePath>fonts/<file>`, so a site served under a sub-path (Vite `base: '/blog/'`) no longer 404s every face at `/fonts/…`. When the option is omitted the document's `<base href>`, then `import.meta.env.BASE_URL`, then `/` apply. `resolveFontBasePath()` is exported.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/app-bond@1.0.1
