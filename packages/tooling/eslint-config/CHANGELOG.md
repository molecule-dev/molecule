# @molecule/eslint-config

## 2.0.9

### Patch Changes

- Fix cross-attempt summary model attribution and public error redaction, reserve complete document anchor namespaces, enforce atomic booking overlap and optimistic updates, normalize nested edit tool aliases, reject empty static verification outputs, and remove remaining documentation em-dashes.
- Report all independent class-name remedies in a single lint pass, normalize edit replacement arguments with conflict rejection, add configurable booking authorizers and atomic status transitions, and update package documentation.
- Use geometric phone active-section selection in margin-notes-html, emit named ForwardRefExoticComponent prop types in app-ui-react, permit empty object destructuring in Playwright fixtures in eslint-config, and tighten package documentation contracts.
- Keep persistent summary caches active across online and keyless builds with a filesystem roundtrip helper, preserve short-section phone reading-line ownership in margin-notes-html, forward root attributes on EmptyState across all five framework UI kits, allow proven client pathname predicates in prefer-generated-client, and tighten companion and resource documentation contracts.

## 2.0.8

### Patch Changes

- Improve molecule-local/no-dropped-action diagnostics with actionable fieldset and submit control remediation guidance.

## 2.0.7

### Patch Changes

- Make `@molecule/app-theme-css-variables` lazy and CSP-safe, allow navigation-only paths in `prefer-generated-resource-clients`, capture structured Playwright check observations in `@molecule/api-ai-tools`, align `@molecule/api-static-site/annotated` provider types and document-level provenance deduplication, return structured measurements from `@molecule/app-margin-notes-html/testing`, and sync subpath and resource operation-map docs.

## 2.0.6

### Patch Changes

- Allow immutable route projections in `effects-preserve-form-edits` and report the specific setter and callback line when a dirty guard is incomplete.

## 2.0.5

### Patch Changes

- Include concrete one-line fix patterns in the prefer-generated-client and effects-preserve-form-edits lint diagnostics.

## 2.0.4

### Patch Changes

- Ignore generated Playwright, coverage, cache, and staging directories in ESLint config, make Vite dev-server auto-open headless-safe, add browser-only `/component` and code-split `/lazy` entries to `@molecule/app-markdown-react-markdown`, add `createProvider()` to `@molecule/api-text-provenance-overlap`, and clarify runnable examples and JSDoc contracts across transcript, provenance, and margin-notes packages.

## 2.0.3

### Patch Changes

- Stabilize phone margin-notes reading anchor against panel height changes, tighten Codex Markdown role/model attribution with Go parity, expand browser globals for public scripts, and update article and summarization Quick Starts.

## 2.0.2

### Patch Changes

- Expand standard browser and DOM globals for unbundled `public/**/*.js` scripts.

## 2.0.1

### Patch Changes

- Skip `molecule-resources/prefer-generated-client` in test files so mocked fetch route checks in unit tests are not flagged.
- Upgrade `typescript-eslint` to `8.77.0` to resolve transitive `minimatch` security advisories in scaffolded projects.

## 2.0.0

### Major Changes

- `no-raw-class-names` reads every place a class name can be written and asks the workspace's own Tailwind build which names are classes, so it now runs in every workspace and leaves an app's own class names alone.
  Its `all-and-tailwind` mode holds a package source to both readings at once: every class name in a class position, and the build's class names wherever else they hide, such as the values of a tone map.
  A report also names the class-map calls that return its classes, read from the workspace's own `@molecule/app-ui-tailwind`, and `eslint --fix` writes them wherever that cannot change what renders.
  The fix writes a class list as the arguments of the class map's own composer and declares `const cm = getClassMap()` at the top of the function that needs it; a tone map a module declares at its top level takes its classes as getters, which read the class map when a value is first read.
  It writes wherever every class of the string is one the workspace's build turns into CSS, so the calls return the same text; a single bare word that only a name vouches for is named and left.
  A new rule, `molecule-local/no-class-map-at-module-load`, reports a `getClassMap()` that runs as its module loads, which throws when the app starts.
  The fix keeps the whitespace that joins a class list to the value beside it (`cm.sp('p', 4) + ' ' + tone`), and writes a list the app's class composer would change joined as it stood.
  The fix and the call it names read a colour the app defines once the app declares it in `src/app-colors.d.ts`; until then the report names the declaration to add.
  A template with holes and a list joined from an array are rewritten as the parts they join (`[cm.flex(), size].join(' ')`), and a list joined from an array is now reported where a class attribute takes it, which it never was.
  A getter is written only where nothing reads the value as the module loads; elsewhere the value stays what it was and the report names the calls.
  An argument of a call on the class map is a value, under a condition as without one (`cm.when({ on: 'hover' }).bgColor('border-secondary')`), so a colour whose name is also a class stays in quotes.
  A constant a module declares for its own use (`const focusRing = 'focus:ring-2'`) becomes a function that reads the class map (`const focusRing = () => getClassMap().when({ on: 'focus' }).ring(2)`) and each read of it in the module a call; a list of such class lists holds a function an element at a time.
  Two spellings are one rule when they differ only by a zero written with its unit, by a zero after the point of a number, by the kind of quotes a text is written in, by the space a colour mixed towards transparent is mixed in, or by the class's own name said in its value (a font family named after its class).
  The rule reads the font families and styles the app declares through its bond, names a font family that is not declared together with the declaration to add (`src/app-fonts.d.ts`), and its fix leaves out a class that draws nothing (`transform`), emptying a string that holds nothing else.
  A class the class map reads as it stands names no family (`font-bold` is a weight), so only a family a call needs declared is named; a family a class reads from the theme's variable for it (`[font-family:var(--font-data)]`) is named the same way.
  The whitespace at the edge of a string is kept inside a template's hole and inside a list too, wherever something stands beside it, as it was for a sum (`object-cover${on ? ' ' + cm.blur(2) : ''}`).
  A template is written as one list where a hole is glued to its text and its own value begins, or ends, with whitespace or with nothing, joined to that text as the template joined it.
  A literal under `as const` is replaced as that assertion, a list a declaration wraps in `as const` holds a function an element, and a list's length may be read.
  A member that returns several classes is read where they all stand in one class list (`[scrollbar-width:none] [&::-webkit-scrollbar]:hidden` is `cm.hideScrollbar`), and a class written beside them that no browser in use honours (`[-ms-overflow-style:none]`) goes with them.
  A class that draws nothing, beside names that are not classes of the build (`'glass-panel transform'`) or in the text of a template, is taken out of the string as the string is written; the whitespace at an edge of the string stays for whatever stands beside it, a string joined to a value keeps the whitespace that joins them, and a name given to the DOM (`classList.add('transform')`) is named and left.
  A text of a template that had a report of its own is reported once.
  Two spellings are one rule when they differ only by a filter's share written as a number or as its percent (`grayscale-[0.3]` and `grayscale-30`), by `rgb` and `rgba`, by the whitespace after a comma, or by a `!` written after a class and before it.
  A workspace that neither declares Tailwind/NativeWind nor imports it in a stylesheet gets no Tailwind oracle, even when a sibling workspace in the same monorepo hoists `@tailwindcss/node`.
  In tailwind-only mode, template literals with non-Tailwind custom stylesheet prefixes (such as `` `language-${lang}` ``) are no longer reported as built Tailwind utilities.

## 1.3.0

### Minor Changes

- Report a `beforeEach` or `beforeAll` callback that returns a mock, which Vitest calls as the hook's teardown, in test files; the autofix moves the call into a block body.

## 1.2.0

### Minor Changes

- Report assertions on an optional chain that pass when its object is missing, in test files.
- Add `no-vite-import-meta`, enabled outside test files in a workspace that depends on `react-native`: it reports `import.meta.env`, `import.meta.glob` and `import.meta.hot`, which are undefined in an app Metro bundles.

## 1.1.2

### Patch Changes

- Each scaffold rule now lives in its own module under `rules/scaffold/`, and `rules/prefer-declared-clients.mjs` holds only that rule (it still re-exports `scaffoldRules`).

## 1.1.1

### Patch Changes

- `router-commits-with-url` also moves `StaticRouter` and `StaticRouterProvider` imports from React Router to `@molecule/app-routing-react-router`, and its messages say the bond's routers give the app the molecule router.

## 1.1.0

### Minor Changes

- Add `@molecule/eslint-config`: the ESLint flat config for Molecule workspaces (TypeScript, import order, accessibility and the `molecule-local` rules), with framework rules switched on by the workspace's own `package.json`. Each rule module is also importable as `@molecule/eslint-config/rules/<name>.mjs`.
