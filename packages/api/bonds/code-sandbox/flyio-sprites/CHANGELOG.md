# @molecule/api-code-sandbox-flyio-sprites

## 1.1.6

### Patch Changes

- Add typed summary and provenance publication helpers, render-time markdown piece attributes, and improved Sprites directory ownership handling.

## 1.1.5

### Patch Changes

- Use setProvider from @molecule/api-code-sandbox in Quick Start examples so sandbox providers register under the code-sandbox bond category.

## 1.1.4

### Patch Changes

- Apply defaultIdleAction to forked Sprites 2 sandboxes and self-unlink staged spawn scripts at launch instead of executing cleanup on stream close.

## 1.1.3

### Patch Changes

- Fix `ensureService` target detection so legacy `@fly/sprites` handles carrying a `.client` property continue using the legacy `SpriteLike` path instead of routing to Sprites 2.

## 1.1.2

### Patch Changes

- Attach `code: 'ENOENT'` and `statusCode: 404` to missing-file errors from `readFile`, `readFileBytes`, and `exportFiles`.
- Fix `ensureService` target detection so legacy `@fly/sprites` handles carrying a `.client` property continue using the legacy `SpriteLike` path instead of routing to Sprites 2.

## 1.1.1

### Patch Changes

- Stage shell commands and creation env scripts exceeding Fly Sprites 2's 8 KiB per-argument limit through `/fs/write` before execution.

## 1.1.0

### Minor Changes

- Upgrade Fly Sprites sandbox bond to native Sprites 2 (`2026-12-01`) API without `@fly/sprites`, adding full lifecycle suspend/resume, checkpoint template forking, binary file operations, WebSocket PTY spawn, org capacity reporting, and per-service public URLs.

## 1.0.12

### Patch Changes

- Return clean client errors for malformed JSON bodies and invalid UUID lookups, pass per-route rate-limit options without mutating global config, guard non-string crypto inputs, and warn once on unsupported Sprites file watching.

## 1.0.11

### Patch Changes

- Fix request validation, error handling, provider compatibility, and peer dependency ranges across API packages.

## 1.0.10

### Patch Changes

- An environment variable name that is not a shell identifier is refused before any sprite is created. It used to be written into the file every launcher runs, where a name with a line break or a backtick ran as a command.

## 1.0.9

### Patch Changes

- Every error and label these packages show has one English text that matches its locale bond and is translated in every supported language; values are passed as {{placeholders}} instead of being written into the English.

## 1.0.8

### Patch Changes

- Rejections that were discarded silently are now logged, or kept as commented no-ops where ignoring them is correct.

## 1.0.7

### Patch Changes

- Preserve sandbox identity when lookups fail and reject incomplete recovery listings.

## 1.0.6

### Patch Changes

- The README lists every member of long type declarations and keeps long descriptions whole.

## 1.0.5

### Patch Changes

- Preserve authored TypeScript declarations in generated API documentation.

## 1.0.3

### Patch Changes

- 22f9459: Importing this server-only package into a browser bundle now fails immediately with a message naming the package, instead of a confusing error from deep inside a dependency.
