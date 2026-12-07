---
'@molecule/app-ui': minor
'@molecule/app-ui-tailwind': minor
'@molecule/app-ui-tailwind-glass': patch
'@molecule/app-ui-nativewind': patch
---

The class map gains typed style primitives for spacing, layout, size, type, theme colours, surfaces, effects and motion, each available under a condition through `cm.when(...)`.
`classesUsedIn` reads the classes a source file's class-map calls return, for a build that hands them to its styling tool.
`classCallSource` reads a class back into the call that returns it, so a lint rule can name that call for a class written as text and write it in its place.
`theme.css` is the molecule theme on its own; `base.css` imports it and adds the list of every value a primitive can return, which only a build that cannot read the calls needs.
