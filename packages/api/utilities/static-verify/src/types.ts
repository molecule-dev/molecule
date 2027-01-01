/**
 * Public TypeScript interfaces for `@molecule/api-static-verify`.
 *
 * @module
 */

/** Environment variable map used when collecting configured secrets to guard against output leakage. */
export type SecretEnvMap = Readonly<Record<string, string | undefined>>

/** A configured secret environment variable with precomputed encoding and byte variants for output scanning. */
export interface ConfiguredSecret {
  /** Environment variable name (safe to include in diagnostics). */
  name: string
  /** Raw secret value (never included in diagnostics). */
  value: string
  /** Encoded and escaped string variants searched across text and path outputs. */
  variants: string[]
  /** Raw UTF-8, Latin-1, and UTF-16LE byte buffers searched across binary and text files. */
  byteVariants: Buffer[]
}

/** Options for {@link decodeHtmlEntities}. */
export interface DecodeHtmlEntitiesOptions {
  /**
   * When true, apply WHATWG HTML5 attribute-value rules that suppress legacy semicolon-less
   * named character references when immediately followed by `[A-Za-z0-9=]`.
   */
  inAttribute?: boolean
}

/** Options for {@link sanitizeUrlForError}. */
export interface SanitizeUrlOptions {
  /** Include the sanitized `#fragment` in the diagnostic output (defaults to false). */
  includeFragment?: boolean
  /** Pre-parsed WHATWG URL used to guarantee embedded userinfo credentials are redacted. */
  resolvedUrl?: URL
}

/** A single URL reference collected from an HTML document. */
export interface HtmlReference {
  /** Human-readable reference label used in diagnostics (for example, `'image'`, `'internal link'`, `'iframe'`). */
  kind: string
  /**
   * Ownership classification:
   * - `'anchor'`: navigation links (`<a>`, `<area>`) that may target parent-domain absolute HTTP(S) URLs outside a mounted `basePath`.
   * - `'embedded'`: embedded document frames (`<iframe>`, `<object>`) that may resolve directory `index.html` targets but must remain inside `basePath`.
   * - `'asset'`: subresource files (`<img>`, `<script>`, `<link>`, `<source>`, `<video>`, `<audio>`, `<track>`, `<embed>`, `<input type="image">`) that must resolve a regular file inside `basePath`.
   */
  targetType: 'anchor' | 'embedded' | 'asset'
  /** Trimmed attribute value collected from the HTML tag. */
  rawUrl: string
}

/** A deployment-facing URL attribute extracted from active HTML markup (`href`, `src`, `action`, `canonical`, `og:url`, etc.). */
export interface HtmlDeploymentUrl {
  /** Human-readable attribute label used in diagnostics (for example `'canonical link'`, `'og:url meta'`, `'form action'`, `'link href'`). */
  kind: string
  /** Lowercase HTML tag name (for example `'a'`, `'link'`, `'meta'`, `'form'`, `'base'`). */
  tagName: string
  /** Lowercase HTML attribute name (for example `'href'`, `'src'`, `'action'`, `'content'`). */
  attribute: string
  /** Trimmed attribute value collected from the HTML tag. */
  rawUrl: string
}

/** Parsed links, deployment URL attributes, fragment anchors, and optional `<base href>` extracted from an HTML document. */
export interface ParsedHtmlInfo {
  /** Local and external URL references discovered in active document markup. */
  refs: HtmlReference[]
  /**
   * Active deployment-facing URL attributes (`<base href>`, `href`/`src`/`srcset`/`poster`/`data`
   * refs, `<link href>` including `canonical`, `<form action>`/`formaction`, and URL `<meta>` tags
   * such as `og:url`). Excludes prose text, `<code>`/`<pre>`, comments, rawtext, and inert `<template>`.
   */
  deploymentUrls: HtmlDeploymentUrl[]
  /** Active `id` and `<a name>` fragment targets outside inert `<template>` trees. */
  anchors: Set<string>
  /**
   * Duplicate active HTML element `id` values outside inert `<template>` trees, comments,
   * and rawtext elements, in deterministic first-duplicate order.
   */
  duplicateIds: string[]
  /** First non-empty `<base href>` appearing before `<body>`, if present. */
  baseHref?: string
}

/** Options for {@link verifyStagedOutput}. */
export interface VerifyStagedOutputOptions {
  /** Configured base path (for example `'/'` or `'/blog/'`) used to normalize local HTML asset and link paths. */
  basePath?: string
  /** Configured site URL (for example `'https://example.com'`) so same-origin absolute URLs are verified. */
  siteUrl?: string
  /** Outer staging root that will be published (defaults to `stagingDir`); scanned whole for secrets and symlinks. */
  publishRoot?: string
  /** Environment variables scanned for configured secrets (defaults to `process.env`). */
  env?: SecretEnvMap
  /**
   * When true, permit local/loopback deployment URLs (`localhost`, `127.0.0.1`, `[::1]`, `0.0.0.0`)
   * inside HTML deployment attributes (`href`, `src`, `action`, `canonical`, `og:url`). Defaults to `false`.
   */
  allowLocalDeploymentUrls?: boolean
  /** Permit duplicate active element `id` attributes inside an HTML document (defaults to `false`). */
  allowDuplicateIds?: boolean
}

/** Options for {@link copyPublicDirSafely}. */
export interface CopyPublicDirOptions {
  /** Environment variables scanned when redacting error messages (defaults to `process.env`). */
  env?: SecretEnvMap
}

/** Options for {@link writeStagedFile} and {@link writeTextFile}. */
export interface WriteStagedFileOptions {
  /** Environment variables scanned when redacting error messages (defaults to `process.env`). */
  env?: SecretEnvMap
}

/** Options for {@link swapStagedDirectory}. */
export interface SwapStagedDirectoryOptions {
  /** Prefix for the temporary sibling backup directory used during rollback-safe swap (defaults to `'.dist-backup-'`). */
  backupPrefix?: string
  /** Optional filesystem rename override (defaults to `node:fs/promises.rename`). */
  renamer?: (from: string, to: string) => Promise<void>
}

/** Helper context passed to the `build` callback of {@link publishStagedBuild}. */
export interface StagedPublishContext {
  /** Top-level sibling staging directory created beside `outDir`. */
  stagingDir: string
  /** Resolved emit directory inside `stagingDir` (mounted subpath when `mountBasePath` is true). */
  emitRoot: string
  /** Canonical file paths written so far, used to detect duplicate output collisions. */
  written: Set<string>
  /** Write a UTF-8 string or raw binary buffer safely inside `emitRoot` with containment and collision checks. */
  writeFile: (relPath: string, content: string | Uint8Array) => Promise<void>
  /** Write a UTF-8 text file safely inside `emitRoot` with containment and collision checks. */
  writeTextFile: (relPath: string, content: string) => Promise<void>
  /** Copy a public asset directory into `emitRoot`, rejecting symlinks and skipping `outDir` and `stagingDir`. */
  copyPublicDir: (publicDir: string, excludedDirs?: readonly string[]) => Promise<void>
}

/** Options for {@link publishStagedBuild}. */
export interface PublishStagedBuildOptions {
  /** Final output directory (for example `dist`). */
  outDir: string
  /** Configured base path (defaults to `'/'`). */
  basePath?: string
  /** Configured site URL used to verify same-origin URLs. */
  siteUrl?: string
  /** When true and `basePath` is a subpath, emit output under `<outDir>/<subpath>/`. */
  mountBasePath?: boolean
  /** Environment variables scanned for configured secrets (defaults to `process.env`). */
  env?: SecretEnvMap
  /** Prefix for the temporary sibling staging directory (defaults to `'.dist-staging-'`). */
  stagingPrefix?: string
  /** Prefix for the temporary sibling backup directory during atomic swap (defaults to `'.dist-backup-'`). */
  backupPrefix?: string
  /** Producer callback that copies public files, renders HTML, and emits extra outputs into staging. */
  build: (ctx: StagedPublishContext) => Promise<void> | void
  /** Optional custom validation run on `emitRoot` before mandatory {@link verifyStagedOutput} and atomic swap. */
  validateDist?: (
    emitRoot: string,
    ctx: { stagingDir: string; emitRoot: string },
  ) => Promise<void> | void
  /** Optional filesystem rename override passed to {@link swapStagedDirectory}. */
  swapRenamer?: (from: string, to: string) => Promise<void>
  /** Permit local/loopback URLs in HTML deployment attributes (defaults to `false`). */
  allowLocalDeploymentUrls?: boolean
  /** Permit duplicate active element `id` attributes inside an HTML document (defaults to `false`). */
  allowDuplicateIds?: boolean
}

/** Result returned by {@link publishStagedBuild}. */
export interface PublishStagedBuildResult {
  /** Resolved final output directory path. */
  outDir: string
  /** Total regular files verified across the published staging root. */
  fileCount: number
}

/** Options for {@link assertPublishedLinks}. */
export interface AssertPublishedLinksOptions {
  /** Configured base path (defaults to `'/'`). */
  basePath?: string
  /** Configured site URL so same-origin absolute URLs are verified. */
  siteUrl?: string
  /** When true and `basePath` is a subpath, verify HTML under `<outDir>/<subpath>/` while scanning whole `outDir`. */
  mountBasePath?: boolean
  /** Explicit outer publish root (defaults to `outDir`). */
  publishRoot?: string
  /** Environment variables scanned for configured secrets (defaults to `process.env`). */
  env?: SecretEnvMap
  /** Permit local/loopback URLs in HTML deployment attributes (defaults to `false`). */
  allowLocalDeploymentUrls?: boolean
  /** Permit duplicate active element `id` attributes inside an HTML document (defaults to `false`). */
  allowDuplicateIds?: boolean
}

/** Options for {@link assertNoLocalDeploymentUrls}. */
export interface AssertNoLocalDeploymentUrlsOptions {
  /** Configured base path (defaults to `'/'`). */
  basePath?: string
  /** When true and `basePath` is a subpath, inspect HTML under `<outDir>/<subpath>/`. */
  mountBasePath?: boolean
  /** Environment variables scanned when redacting error messages (defaults to `process.env`). */
  env?: SecretEnvMap
}

/** Options for {@link assertMountedAssets}. */
export interface AssertMountedAssetsOptions {
  /** Configured base path (defaults to `'/'`). */
  basePath?: string
  /** When true and `basePath` is a subpath, expect assets under `<outDir>/<subpath>/`. */
  mountBasePath?: boolean
  /** Relative file paths required to exist as regular non-symlink files inside the resolved emit root. */
  requiredFiles?: readonly string[]
  /** When true, require every path in `requiredFiles` to contain at least 1 byte (defaults to false). */
  requireNonEmpty?: boolean
  /** Relative paths that must not exist at the unmounted `outDir` root when `mountBasePath` is true. */
  forbiddenAtRoot?: readonly string[]
  /**
   * When true (default) and `mountBasePath` is true with a non-root `basePath`, also assert that
   * none of `requiredFiles` leaked as regular files at the unmounted `outDir` root.
   */
  forbidRequiredAtRoot?: boolean
  /** Environment variables scanned when redacting error messages (defaults to `process.env`). */
  env?: SecretEnvMap
}

/** Result returned by {@link assertMountedAssets}. */
export interface MountedAssetsAssertionResult {
  /** Canonical mounted emit directory verified on disk. */
  emitRoot: string
  /** Normalized relative paths confirmed to exist under `emitRoot`. */
  verifiedFiles: string[]
}

/** Options for {@link assertOutputOwnership}. */
export interface AssertOutputOwnershipOptions {
  /** Configured base path (defaults to `'/'`). */
  basePath?: string
  /** When true and `basePath` is a subpath, assert that no stray files exist outside the mounted directory path. */
  mountBasePath?: boolean
  /** Configured site URL so same-origin URL ownership rules are enforced. */
  siteUrl?: string
  /** Top-level entry names permitted at `outDir` root alongside the mounted subpath (for example `['.nojekyll', 'CNAME']`). */
  allowedRootEntries?: readonly string[]
  /** Environment variables scanned for configured secrets (defaults to `process.env`). */
  env?: SecretEnvMap
  /** Permit local/loopback URLs in HTML deployment attributes (defaults to `false`). */
  allowLocalDeploymentUrls?: boolean
  /** Permit duplicate active element `id` attributes inside an HTML document (defaults to `false`). */
  allowDuplicateIds?: boolean
}

/** Options for {@link assertDraftsExcluded}. */
export interface AssertDraftsExcludedOptions {
  /** Configured base path (defaults to `'/'`). */
  basePath?: string
  /** When true and `basePath` is a subpath, resolve `forbiddenPaths` under `<outDir>/<subpath>/`. */
  mountBasePath?: boolean
  /** Draft slugs that must not appear as output path segments or route/JSON slug references. */
  draftSlugs?: readonly string[]
  /** Exact substrings (such as draft titles or markers) that must not appear in any published file. */
  forbiddenSubstrings?: readonly string[]
  /** Relative paths under the emit root that must not exist on disk. */
  forbiddenPaths?: readonly string[]
  /** Environment variables scanned when redacting error messages (defaults to `process.env`). */
  env?: SecretEnvMap
}

/** Options for {@link snapshotSourceFiles} and {@link assertSourceFilesUnchanged}. */
export interface SnapshotSourcesOptions {
  /**
   * Entry names or trailing-wildcard prefixes (such as `'.dist-*'`) skipped during traversal.
   * Defaults to `['node_modules', '.git', 'dist', '.dist-*']`.
   */
  ignore?: readonly string[]
}

/** Content-hash snapshot of a source directory tree taken before running a build or generator. */
export interface SourceSnapshot {
  /** Canonical directory path that was snapshotted. */
  rootDir: string
  /** Resolved ignore patterns recorded so {@link assertSourceFilesUnchanged} replays the exact traversal. */
  ignore: readonly string[]
  /** Map of relative POSIX path to SHA-256 hex digest (or `'symlink:<target>'` for symbolic links). */
  files: ReadonlyMap<string, string>
}

/** Context passed to each custom {@link PublishedSitePolicyCheck}. */
export interface PublishedSitePolicyCheckContext {
  /** Canonical published output directory. */
  readonly outDir: string
  /** Canonical emit directory inside `outDir`. */
  readonly emitRoot: string
  /** Normalized deployment base path. */
  readonly basePath: string
  /** Whether output is mounted under `<outDir>/<subpath>/`. */
  readonly mountBasePath: boolean
}

/** Custom policy check executed by {@link verifyPublishedSite}. */
export interface PublishedSitePolicyCheck {
  /** Policy name reported in results and failures. */
  readonly name: string
  /** Policy assertion; throw an `Error` on violation. */
  readonly run: (ctx: PublishedSitePolicyCheckContext) => Promise<void> | void
}

/** Status of one check in {@link PublishedSiteVerificationResult}. */
export interface PublishedSiteCheckResult {
  /** Outcome (`'pass'`, `'fail'`, or `'skipped'`). */
  readonly status: 'pass' | 'fail' | 'skipped'
  /** Redacted error message when `status === 'fail'`. */
  readonly error?: string
}

/** Single recorded failure from {@link verifyPublishedSite}. */
export interface PublishedSiteVerificationFailure {
  /** Check identifier (`'sources'`, `'assets'`, `'ownership'`, `'links'`, `'deploymentUrls'`, `'uniqueIds'`, `'drafts'`, or `'policy'`). */
  readonly check: string
  /** Redacted failure message. */
  readonly message: string
  /** Policy name when `check === 'policy'`. */
  readonly policy?: string
}

/** Per-check results reported by {@link verifyPublishedSite}. */
export interface PublishedSiteVerificationChecks {
  readonly sources: PublishedSiteCheckResult
  readonly assets: PublishedSiteCheckResult
  readonly ownership: PublishedSiteCheckResult
  readonly links: PublishedSiteCheckResult
  readonly deploymentUrls: PublishedSiteCheckResult
  readonly uniqueIds: PublishedSiteCheckResult
  readonly drafts: PublishedSiteCheckResult
  readonly policies: ReadonlyArray<PublishedSiteCheckResult & { readonly name: string }>
}

/** Options for {@link assertPublishedSite}. */
export interface AssertPublishedSiteOptions {
  /** Configured base path (defaults to `'/'`). */
  basePath?: string
  /** Configured site URL for same-origin verification. */
  siteUrl?: string
  /** When true and `basePath` is a subpath, assert mounted output layout under `<outDir>/<subpath>/`. */
  mountBasePath?: boolean
  /** Relative paths required inside the emit root. */
  requiredFiles?: readonly string[]
  /** When true, require every path in `requiredFiles` to contain at least 1 byte. */
  requireNonEmpty?: boolean
  /** Relative paths forbidden at the unmounted `outDir` root when mounted. */
  forbiddenAtRoot?: readonly string[]
  /** Whether to forbid `requiredFiles` as regular files at the unmounted root (defaults to true). */
  forbidRequiredAtRoot?: boolean
  /** Top-level entry names allowed at `outDir` root outside a mounted subpath. */
  allowedRootEntries?: readonly string[]
  /** Draft slugs that must be absent from output paths and route/JSON references. */
  draftSlugs?: readonly string[]
  /** Exact substrings that must not appear in any published output file. */
  forbiddenSubstrings?: readonly string[]
  /** Relative paths under the emit root that must not exist. */
  forbiddenPaths?: readonly string[]
  /** Single pre-build source snapshot to verify unchanged after build. */
  sourceSnapshot?: SourceSnapshot
  /** Multiple pre-build source snapshots to verify unchanged after build. */
  sourceSnapshots?: readonly SourceSnapshot[]
  /** Environment variables scanned for configured secrets (defaults to `process.env`). */
  env?: SecretEnvMap
  /** Permit local/loopback URLs in HTML deployment attributes (defaults to `false`). */
  allowLocalDeploymentUrls?: boolean
  /** Permit duplicate active element `id` attributes inside an HTML document (defaults to `false`). */
  allowDuplicateIds?: boolean
  /** Permit an empty published output directory with 0 emitted files (defaults to `false`). */
  allowEmptyOutput?: boolean
  /** Permit a published output directory with emitted files but 0 HTML documents (defaults to `false`). */
  allowNoHtml?: boolean
  /** Optional custom site-specific policy checks executed after built-in checks. */
  policies?: readonly PublishedSitePolicyCheck[]
}

/** Options for {@link verifyPublishedSite}. */
export interface VerifyPublishedSiteOptions extends AssertPublishedSiteOptions {
  /** When true, throw a redacted aggregated error if any check fails (defaults to `false`). */
  throwOnFailure?: boolean
}

/** Inspectable verification result returned by {@link verifyPublishedSite}. */
export interface PublishedSiteVerificationResult {
  /** `true` when every executed check passed. */
  readonly ok: boolean
  /** Resolved published output directory. */
  readonly outDir: string
  /** Resolved emit directory inside `outDir`. */
  readonly emitRoot: string
  /** Normalized deployment base path. */
  readonly basePath: string
  /** Whether output is mounted under `<outDir>/<subpath>/`. */
  readonly mountBasePath: boolean
  /** Total regular files scanned under `outDir`. */
  readonly fileCount: number
  /** Total HTML files inspected under `emitRoot`. */
  readonly htmlFileCount: number
  /** Normalized relative paths confirmed by `requiredFiles`. */
  readonly verifiedRequiredFiles: string[]
  /** Per-check status map across built-in assertions and optional policies. */
  readonly checks: PublishedSiteVerificationChecks
  /** All collected failures in execution order. */
  readonly failures: readonly PublishedSiteVerificationFailure[]
}

/** Summary returned by {@link assertPublishedSite}. */
export interface PublishedSiteAssertionSummary {
  /** Always `true` when {@link assertPublishedSite} resolves. */
  readonly ok: true
  /** Total regular files verified across the published output directory. */
  fileCount: number
  /** Total HTML files inspected under `emitRoot`. */
  htmlFileCount: number
  /** Canonical emit directory inside `outDir`. */
  emitRoot: string
  /** Normalized relative paths confirmed by `requiredFiles`. */
  verifiedRequiredFiles: string[]
  /** Per-check status map from {@link verifyPublishedSite}. */
  readonly checks: PublishedSiteVerificationChecks
}
