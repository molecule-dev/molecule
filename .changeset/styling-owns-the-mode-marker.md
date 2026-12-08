---
'@molecule/app-styling': minor
'@molecule/app-ui-tailwind': patch
'@molecule/app-styling-tailwind': patch
'@molecule/app-theme-css-variables': patch
'@molecule/app-solid': patch
'@molecule/app-markdown-react-markdown': patch
---

The styling takes a mode marker: `setModeMarker` registers how an element is marked light or dark and `applyMode` applies it, so a styling bond owns that class and a theme bond names none.
`MarkdownContent` takes its default class list from the class map's `prose`, so long-form text follows the app's theme in light and dark; with no class map bonded the container takes no class.
