---
'@molecule/app-vite-config-default': minor
---

The build gives Tailwind every class the app's class-map calls return and stops at the line of a call whose value it cannot see.
The build loads the Tailwind bond's theme without the list of every value a primitive can return, so the stylesheet holds no class the app never calls.
`classMapCandidatesPlugin` is exported from `/class-map` for a config that builds its own plugin list.
The app's `typescript` is a peer: the build reads the app's source with it.
A declaration file (`.d.ts`) is left out of what Tailwind scans, so a class name that a type only mentions is not built into the stylesheet.
The build reads what the app declares in those files, so a colour, a font family or a style a call passes in a variable reaches the stylesheet, and a style the app defines is a class of its own.
