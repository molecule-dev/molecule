---
'@molecule/app-ui': minor
'@molecule/app-ui-tailwind': minor
'@molecule/app-ui-tailwind-glass': patch
'@molecule/app-ui-nativewind': patch
'@molecule/app-icons': patch
---

The class map gains typed style primitives for spacing, layout, size, type, theme colours, surfaces, effects and motion, each available under a condition through `cm.when(...)`.
`classesUsedIn` reads the classes a source file's class-map calls return, for a build that hands them to its styling tool.
`classCallSource` reads a class back into the call that returns it, so a lint rule can name that call for a class written as text and write it in its place.
`classesUsedIn` reads an argument written `undefined` as the optional argument it stands for, so a call like `cm.borderWidth(undefined, 'bottom')` builds.
A negative fraction of the parent's size (`-top-1/5`) is a length the typed primitives take.
`theme.css` is the molecule theme on its own; `base.css` imports it and adds the list of every value a primitive can return, which only a build that cannot read the calls needs.
A colour argument takes a colour of the standard palette (`emerald-500`), a colour the app declares in `src/app-colors.d.ts` (`tile-absent`), a CSS variable read where the element sits (`{ var: '--chart-color' }`) and `inherit`.
`classCallSource` reads a class that names a colour of the app's when it is given the app's colour names.
`classCallSource` reads a class written another way (`flex-shrink-0` for `shrink-0`) when it is told that the app's own build gives both spellings one rule.
An interface an app augments with its own names, such as `CustomIconNames`, is declared the way TypeScript documents it.
