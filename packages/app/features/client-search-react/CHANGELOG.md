# @molecule/app-client-search-react

## 1.3.0

### Minor Changes

- Add optional layout, rendering, and keyboard-navigation customization props across UI feature packages in React, Angular, Solid, Svelte, and Vue while preserving default rendering.

## 1.2.2

### Patch Changes

- Leave `Home` and `End` untouched inside `<textarea>` elements by default in `useListNavigation`, and add `homeEnd`, `selectOnTab`, and `selectFirstOnEnter` options.

## 1.2.1

### Patch Changes

- Accepts the next major version of the framework binding.

## 1.2.0

### Minor Changes

- Search sessions support portable field refs and select the current query when focused on web and React Native.

## 1.1.0

### Minor Changes

- `useSearchSession`, `useLazyDocs` and `useClientSearchIndex` read their latest callbacks and options through the hooks of `@molecule/app-react/render`, so a render React discards no longer leaks into the committed search; the package now peers on `@molecule/app-react` 4.8 or later.

## 1.0.6

### Patch Changes

- Declare the peers this package loads on start-up as required instead of optional.

## 1.0.5

### Patch Changes

- Preserve authored TypeScript declarations in generated API documentation.

## 1.0.3

### Patch Changes

- a630a78: When no record holds every word typed, the session's augmenting hits (for example the ones a semantic index finds) lead the list instead of following it.

## 1.0.2

### Patch Changes

- 44ba621: formatQuery and highlightMatches in the core; useSearchSession (hash state, remembered query, keyboard, augment) and useLazyDocs in the React package.

## 1.0.1

### Patch Changes

- d2d82c2: React hooks for `@molecule/app-client-search`: `useClientSearchIndex`, `useClientSearch` and `useListNavigation`.
