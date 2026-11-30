# @molecule/app-ui-tailwind

## 1.6.0

### Minor Changes

- Add shared Express route helpers, optional follow/reaction peers and cascade comment cleanup for articles, optional guest commenting and trimmed body validation for articles and comments, and built-in skip-link and focus-visible accessibility styles.

## 1.5.1

### Patch Changes

- Types responsive and fixed grid column variants against the styling bond.

## 1.5.0

### Minor Changes

- Exports the checkbox and radio mark paths as `checkMarkPaths`, and adds `checkFieldMark` and `tableCellWithCheckbox` to the ClassMap.

## 1.4.0

### Minor Changes

- Export `base.css`'s colour tokens as data (`colorTokens`) and resolve a theme to their CSS variable values (`themeVariables`); `base.css` now defines `font-inherit`.

## 1.3.0

### Minor Changes

- Implement the ClassMap's tone classes.

### Patch Changes

- Every clickable surface is reachable and operable from the keyboard and named for screen readers, using native buttons and radios where they fit.

## 1.2.12

### Patch Changes

- `base.css` defines the `dark` variant on `[data-mol-mode='dark']`, so `dark:` utilities follow the active theme instead of the browser's color-scheme preference.

## 1.2.11

### Patch Changes

- Feature components style through ClassMap tokens instead of raw class names, so a styling bond swap restyles them too; the Tailwind bond renders the same classes as before.

## 1.2.10

### Patch Changes

- ClassMap tokens for truncated text, minimum width, `object-cover`, pointer events, a left-docked drawer and the user menu parts, with numeric sizes safelisted; the React and React Native components use them instead of raw class names.

## 1.2.9

### Patch Changes

- Align generated API documentation with source declarations and signatures.

## 1.2.8

### Patch Changes

- Preserve authored TypeScript declarations in generated API documentation.

## 1.2.6

### Patch Changes

- Switch: the track button now carries a 40×40 `after:` touch hit-area (visual sm/md/lg unchanged) — meets WCAG 2.5.8 by default instead of shipping 20–28px targets. ThemeToggle trigger grew from 30px to a 40×40 hit area (20px icon centered, visual unchanged).

## 1.2.5

### Patch Changes

- `accentCard` / `accentCardLabel` tokens; the Alert `left-accent` variant now renders the same inset rounded bar instead of a hard border-left.

## 1.2.4

### Patch Changes

- 44ba621: Search UI tokens: searchField, filterChip, kbd, resultList and friends, for search boxes and result lists.

## 1.2.3

### Patch Changes

- 55b76aa: Dialogs and bottom sheets render above other fixed layers (z-index 9999 / 9998).

## 1.2.2

### Patch Changes

- e15c19a: Fleet audit fixes: add `borderL` and `alertLeftAccent` class-map tokens, implement the previously-dropped Alert `variant="left-accent"` (status-colored 4px leading bar, React + Vue), and change the button icon/spinner spacing tokens from `mr-2`/`ml-2` to `shrink-0` (the button's own `gap` already provides spacing — the stacked margins made icons sit off-center).

## 1.2.1

### Patch Changes

- `Switch` has a 40×40 hit area centred on its track; the visual size is unchanged.

## 1.2.0

### Minor Changes

- 6fb7157: Add `hiddenBelow(breakpoint)` and `hiddenFrom(breakpoint)` to the ClassMap, for swapping desktop and phone surfaces in CSS.

## 1.1.2

### Patch Changes

- ae701e1: Dark theme: inline `code`, blockquote text, captions, and `kbd` hints inside `cm.prose` content now use theme tokens — they previously kept the typography plugin's light-theme ink and were nearly unreadable on dark backgrounds.

## 1.1.1

### Patch Changes

- 726053b: `appLayout` no longer pads the top by 55px (the shell's header renders in flow, so the pad cleared a header that never overlapped) and `headerBar` carries no background or shadow by default — apps that want a chrome bar pass their own header classes.

## 1.1.0

### Minor Changes

- 1f01d1f: Add `UIClassMap.touchTargetCompact` — a 36px coarse-pointer hit-area floor for inline CTAs in dense surfaces (banner/chat-card actions) where the full 44px `touchTarget` is visually heavy; chat notice-card actions with a semantic `color` now use it.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/app-styling@1.0.1
  - @molecule/app-ui@1.0.1
